// fake-mxc-sdk.ts — un faux `@microsoft/mxc-sdk`, résolu par le VRAI courtier
// du bac à sable depuis `sdkFrom` (le motif de mxc-broker.test.ts).
//
// Partagé par les suites du paquet sandbox (ce que MXC reçoit, ce que la sonde
// conclut) et par celles du moteur shell (le régime d'une commande lancée
// après la sonde) : un seul faux, pour qu'ils ne divergent pas.

import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Un refus de MXC avant qu'un conteneur existe (mots d'illustration, cités comme donnée). */
export const FAKE_MXC_REFUSAL = {
  code: 'policy_validation',
  message: 'ingress.hostLoopback is not supported by this version of Windows',
  remediation: 'Update Windows.',
} as const;

export interface FakeMxcSdk {
  /** Le fichier depuis lequel le courtier résout le faux paquet. */
  sdkFrom: string;
  /** Le chargement du faux paquet, pour `mxcBackend(load, …)`. */
  load: () => Promise<never>;
  /** Chaque demande que le faux a REÇUE, dans l'ordre. */
  received: () => Array<Record<string, unknown>>;
  cleanup: () => void;
}

/**
 * Le faux SDK. Son `spawn` écrit la demande qu'il a REÇUE, une ligne JSON
 * chacune, puis :
 *   - `refuse` : la refuse comme MXC le fait avant de créer un conteneur ;
 *   - `run` : la lance SANS AUCUN confinement — une machine dont le filtre du
 *     conteneur ne tient pas ;
 *   - `offline` : comme `run`, sur une machine sans route vers internet : toute
 *     connexion à une adresse hors de la boucle locale échoue sur-le-champ en
 *     `ENETUNREACH`, ce que Node rend quand aucune route n'existe.
 *
 * Seul Windows lance l'hôte de job (cmd.exe) : `run` et `offline` ne servent
 * qu'aux suites Windows.
 */
export function fakeMxcSdk(mode: 'refuse' | 'run' | 'offline'): FakeMxcSdk {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-fake-mxc-'));
  const sdkDir = join(dir, 'node_modules', '@microsoft', 'mxc-sdk');
  mkdirSync(sdkDir, { recursive: true });
  const record = join(dir, 'received.ndjson');
  writeFileSync(
    join(sdkDir, 'package.json'),
    JSON.stringify({ name: '@microsoft/mxc-sdk', exports: { './v1': './v1.mjs' } }),
  );
  // `offline` : un module chargé avant tout script Node du « conteneur »
  // (NODE_OPTIONS, que l'hôte de job transmet à chaque commande comme ce que
  // le conteneur ajoute). Il remplace `net.connect` pour une adresse hors de
  // la boucle locale.
  const noRoute = join(dir, 'no-route.cjs');
  writeFileSync(
    noRoute,
    `const net = require('node:net');
const original = net.connect;
const local = (h) => h === undefined || h === 'localhost' || h === '::1' || /^127\\./.test(h);
net.connect = net.createConnection = function (...args) {
  const host = typeof args[0] === 'object' && args[0] !== null ? args[0].host : args[1];
  if (local(host)) return original.apply(this, args);
  const socket = new net.Socket();
  process.nextTick(() => socket.emit('error', Object.assign(new Error('connect ENETUNREACH ' + host), { code: 'ENETUNREACH' })));
  return socket;
};
`,
  );
  const refuse = `throw Object.assign(new Error(${JSON.stringify(FAKE_MXC_REFUSAL.message)}), { code: ${JSON.stringify(FAKE_MXC_REFUSAL.code)}, remediation: ${JSON.stringify(FAKE_MXC_REFUSAL.remediation)} });`;
  const extraEnv =
    mode === 'offline'
      ? `{ NODE_OPTIONS: ${JSON.stringify(`--require "${noRoute.replace(/\\/g, '/')}"`)} }`
      : '{}';
  // `run`/`offline` : la commande de la demande est `"<node>" "<job host>"`,
  // lancée telle quelle, sans shell, pour que tuer le « conteneur » tue l'hôte.
  const run = `const argv = [...request.command.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const c = spawnChild(argv[0], argv.slice(1), { cwd: request.workingDirectory, env: { ...request.environment, ...${extraEnv} }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  await new Promise((res, rej) => { c.once('spawn', res); c.once('error', rej); });
  const exited = new Promise((r) => c.once('exit', (code) => r({ exitCode: code })));
  return { id: c.pid, standardInput: c.stdin, standardOutput: c.stdout, standardError: c.stderr, wait: () => exited, kill() { c.kill(); }, dispose() {} };`;
  writeFileSync(
    join(sdkDir, 'v1.mjs'),
    `import { spawn as spawnChild } from 'node:child_process';
import { appendFileSync } from 'node:fs';
export function getPlatformSupport() { return { isSupported: true, reason: '', availableMethods: ['processcontainer'], isolationTier: 'base-container' }; }
export async function spawn(request) {
  appendFileSync(${JSON.stringify(record)}, JSON.stringify(request) + '\\n');
  ${mode === 'refuse' ? refuse : run}
}
`,
  );
  return {
    sdkFrom: join(dir, 'x.js'),
    load: () => import(pathToFileURL(join(sdkDir, 'v1.mjs')).href) as Promise<never>,
    received: () =>
      existsSync(record)
        ? readFileSync(record, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [],
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* laissé au nettoyage de l'OS */
      }
    },
  };
}

/**
 * Un « proxy » côté hôte qui n'est qu'un écouteur TCP nu : ce que la machine
 * laisse passer, sans le proxy de Nodal. Sa forme est celle que `mxcBackend`
 * attend de son fournisseur de proxy.
 */
export async function bareMxcProxy(): Promise<{
  url: string;
  refusedCount: () => number;
  close: () => Promise<void>;
}> {
  const listener = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.end();
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    refusedCount: () => 0,
    close: () => new Promise<void>((r) => listener.close(() => r())),
  };
}

/** Un port de la boucle locale où personne n'écoute : un proxy injoignable. */
export async function closedLocalPort(): Promise<number> {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((r) => listener.close(() => r()));
  return port;
}
