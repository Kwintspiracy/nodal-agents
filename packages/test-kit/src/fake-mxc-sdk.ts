// fake-mxc-sdk.ts — un faux `@microsoft/mxc-sdk`, résolu par le VRAI courtier
// du bac à sable depuis `sdkFrom` (le motif de mxc-broker.test.ts).
//
// Partagé par les suites du paquet sandbox (ce que MXC reçoit, ce que la sonde
// conclut) et par celles du moteur shell (le régime d'une commande lancée
// après la sonde) : un seul faux, pour qu'ils ne divergent pas.

import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  jsonLines,
  parseJsonLines,
  parsePidLines,
  pidLines,
  pidOfLine,
  readLines,
  untilLines,
} from './complete-lines';
import { waitForDeath, watchProcess, type ProcessWatch } from './process-watch';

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
  /** Le pid de chaque « conteneur » (l'hôte de job) que le faux a lancé, dans l'ordre. */
  spawned: () => number[];
  /**
   * Attend que le faux ait reçu au moins `count` demandes, au plus `timeoutMs` ;
   * au-delà, lève en disant ce qu'il a reçu jusque-là (complete-lines.ts).
   */
  untilReceived: (count: number, timeoutMs: number) => Promise<Array<Record<string, unknown>>>;
  /** De même pour les « conteneurs » lancés. */
  untilSpawned: (count: number, timeoutMs: number) => Promise<number[]>;
  /**
   * Ce que le faux tient : une veille (`watchProcess`) sur chaque courtier qui
   * l'a chargé et chaque hôte qu'il a lancé, ouverte dès que leur pid est écrit.
   * Une ligne qui n'est pas un pid n'est pas tenue ; les autres le sont, celles
   * d'après comprises. Un fichier qui ne se lit pas n'est pas tenu ; l'autre
   * l'est. `cleanup()` lève la première de ces erreurs.
   */
  held: () => Promise<{ brokers: ProcessWatch[]; hosts: ProcessWatch[] }>;
  /**
   * Arrête, par ses veilles, chaque courtier et chaque hôte encore vivants, puis
   * ferme les veilles : le `finally` d'un test, pour que rien ne lui survive
   * même quand ce que le test prouve a régressé.
   */
  stop: () => Promise<void>;
  /**
   * Ferme les veilles et retire le dossier du faux. Puis, si le scan des pids a
   * trouvé un fichier faux, le lève : c'est la seule voie de cette erreur.
   * Appelé dans un `finally`, son erreur REMPLACE celle du corps du test : il
   * vient donc en dernier dans ce `finally`, après tout ce qui doit encore être
   * rangé.
   */
  cleanup: () => void;
}

/**
 * Le faux SDK. Son `spawn` écrit la demande qu'il a REÇUE, une ligne JSON
 * chacune, et le pid du courtier qui l'appelle, puis :
 *   - `refuse` : la refuse comme MXC le fait avant de créer un conteneur ;
 *   - `silent` : ne répond JAMAIS, et fige le courtier entier (son fil est
 *     bloqué : il ne lit plus rien, pas même la fin de son entrée) : un
 *     courtier qui ne répond pas ;
 *   - `run` : la lance SANS AUCUN confinement — une machine dont le filtre du
 *     conteneur ne tient pas, et dont un serveur lancé dans le conteneur se
 *     joint depuis la machine.
 *
 * `machine` ajoute à `run` ce que la machine fait du réseau :
 *   - `offline` : aucune route vers internet : toute connexion à une adresse
 *     hors de la boucle locale échoue sur-le-champ en `ENETUNREACH`, ce que
 *     Node rend quand aucune route n'existe ;
 *   - `ingressRefused` : un serveur lancé dans le « conteneur » sur
 *     `127.0.0.1` ne se joint pas depuis la machine (il écoute ailleurs, sur
 *     `127.0.0.2`, et dit le même port) : ce que Windows fait sur certaines
 *     versions ;
 *   - `openDelayMs` : le conteneur ne s'ouvre qu'après ce délai (une machine
 *     lente), le temps qu'une ouverture soit annulée ;
 *   - `killIgnored` : tuer le conteneur ne fait rien (un conteneur coincé que
 *     son courtier ne sait pas arrêter) ;
 *   - `outputThrows` : lire la sortie du conteneur lève, APRÈS qu'il existe (un
 *     traitement du courtier qui échoue avec un conteneur ouvert).
 *
 * Seul Windows lance l'hôte de job (cmd.exe) : `run` ne sert qu'aux suites
 * Windows.
 */
export function fakeMxcSdk(
  mode: 'refuse' | 'run' | 'silent',
  machine: {
    offline?: boolean;
    ingressRefused?: boolean;
    openDelayMs?: number;
    killIgnored?: boolean;
    outputThrows?: boolean;
  } = {},
): FakeMxcSdk {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-fake-mxc-'));
  const sdkDir = join(dir, 'node_modules', '@microsoft', 'mxc-sdk');
  mkdirSync(sdkDir, { recursive: true });
  const record = join(dir, 'received.ndjson');
  const pids = join(dir, 'spawned.txt');
  const brokerPids = join(dir, 'brokers.txt');
  writeFileSync(
    join(sdkDir, 'package.json'),
    JSON.stringify({ name: '@microsoft/mxc-sdk', exports: { './v1': './v1.mjs' } }),
  );
  // La machine : un module chargé avant tout script Node du « conteneur »
  // (NODE_OPTIONS, que l'hôte de job transmet à chaque commande comme ce que
  // le conteneur ajoute).
  const machineModule = join(dir, 'machine.cjs');
  const patches: string[] = [`const net = require('node:net');`];
  if (machine.offline) {
    patches.push(`const original = net.connect;
const local = (h) => h === undefined || h === 'localhost' || h === '::1' || /^127\\./.test(h);
net.connect = net.createConnection = function (...args) {
  const host = typeof args[0] === 'object' && args[0] !== null ? args[0].host : args[1];
  if (local(host)) return original.apply(this, args);
  const socket = new net.Socket();
  process.nextTick(() => socket.emit('error', Object.assign(new Error('connect ENETUNREACH ' + host), { code: 'ENETUNREACH' })));
  return socket;
};`);
  }
  if (machine.ingressRefused) {
    patches.push(`const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] === 'number' && args[1] === '127.0.0.1') args[1] = '127.0.0.2';
  return listen.apply(this, args);
};`);
  }
  writeFileSync(machineModule, patches.join('\n') + '\n');
  const silent = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`;
  const refuse = `throw Object.assign(new Error(${JSON.stringify(FAKE_MXC_REFUSAL.message)}), { code: ${JSON.stringify(FAKE_MXC_REFUSAL.code)}, remediation: ${JSON.stringify(FAKE_MXC_REFUSAL.remediation)} });`;
  const extraEnv =
    machine.offline || machine.ingressRefused
      ? `{ NODE_OPTIONS: ${JSON.stringify(`--require "${machineModule.replace(/\\/g, '/')}"`)} }`
      : '{}';
  // `run` : la commande de la demande est `"<node>" "<job host>"`,
  // lancée telle quelle, sans shell, pour que tuer le « conteneur » tue l'hôte.
  const run = `${machine.openDelayMs ? `await new Promise((r) => setTimeout(r, ${machine.openDelayMs}));` : ''}
  const argv = [...request.command.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const c = spawnChild(argv[0], argv.slice(1), { cwd: request.workingDirectory, env: { ...request.environment, ...${extraEnv} }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  await new Promise((res, rej) => { c.once('spawn', res); c.once('error', rej); });
  appendFileSync(${JSON.stringify(pids)}, c.pid + '\\n');
  const exited = new Promise((r) => c.once('exit', (code) => r({ exitCode: code })));
  return { id: c.pid, standardInput: c.stdin, ${machine.outputThrows ? `get standardOutput() { throw new Error('fake: the container output cannot be read'); }` : 'standardOutput: c.stdout'}, standardError: c.stderr, wait: () => exited, kill() { ${machine.killIgnored ? '' : 'c.kill();'} }, dispose() {} };`;
  writeFileSync(
    join(sdkDir, 'v1.mjs'),
    `import { spawn as spawnChild } from 'node:child_process';
import { appendFileSync } from 'node:fs';
export function getPlatformSupport() { return { isSupported: true, reason: '', availableMethods: ['processcontainer'], isolationTier: 'base-container' }; }
export async function spawn(request) {
  appendFileSync(${JSON.stringify(record)}, JSON.stringify(request) + '\\n');
  appendFileSync(${JSON.stringify(brokerPids)}, process.pid + '\\n');
  ${mode === 'refuse' ? refuse : mode === 'silent' ? silent : run}
}
`,
  );
  // Les veilles, ouvertes dès qu'un pid est écrit (le pid ne peut alors
  // désigner que ce processus) : c'est par elles que le faux arrête les siens.
  const watches = {
    brokers: new Map<number, Promise<ProcessWatch>>(),
    hosts: new Map<number, Promise<ProcessWatch>>(),
  };
  // Le scan ne lève jamais : il tourne dans un minuteur, où une erreur sortirait
  // du worker de test sans nommer le test en cours. Il tient CHAQUE ligne
  // complète qui est un pid : une ligne fausse ne coûte qu'elle-même, et les
  // processus dont le pid la suit sont tenus, donc arrêtés par `stop()`. De
  // même, un fichier qui ne se lit pas ne coûte que lui : l'autre est lu. La
  // première erreur (une ligne qui n'est pas un pid, un fichier qui ne se lit
  // pas) est GARDÉE, et `cleanup()` (que chaque test appelle dans son
  // `finally`) la lève, après avoir fait son travail. Une seule voie.
  // Choix : une erreur gardée le reste, même si une lecture suivante réussit.
  // Une ligne fausse dit un défaut de l'écrivain, pas un instant de l'écriture
  // (`readLines` ne rend que des lignes complètes). Une lecture qui échoue
  // n'est pas le fait de l'écrivain, mais du fichier ou de la machine (le
  // chemin n'est pas un fichier, l'accès est refusé) : pendant qu'elle échouait,
  // les pids de ce fichier n'étaient pas tenus, et un succès suivant ne dit pas
  // que rien n'a été manqué. Elle reste donc dite elle aussi.
  //
  // Une erreur que ce scan ne garde PAS : `watchProcess(pid)` peut rejeter
  // (une prise refusée sous Windows). Sa promesse est rangée telle quelle : si
  // elle rejette avant qu'un `held()` ou un `stop()` l'attende, elle sort du
  // worker comme un rejet non rattrapé, sans nommer le test ; après, ils la
  // relèvent. Inchangé depuis main (#1278, limite écrite).
  let scanFailure: Error | undefined;
  const scan = (): void => {
    for (const [file, into] of [
      [brokerPids, watches.brokers],
      [pids, watches.hosts],
    ] as const) {
      let lines: string[];
      try {
        lines = readLines(file).lines;
      } catch (err) {
        scanFailure ??= new Error(`${file}: ${(err as Error).message}`);
        continue;
      }
      lines.forEach((line, i) => {
        let pid: number;
        try {
          pid = pidOfLine(file, i, line);
        } catch (err) {
          scanFailure ??= err as Error;
          return;
        }
        if (!into.has(pid)) into.set(pid, watchProcess(pid));
      });
    }
  };
  const poll = setInterval(scan, 25);
  poll.unref();
  const held = async (): Promise<{ brokers: ProcessWatch[]; hosts: ProcessWatch[] }> => {
    scan();
    return {
      brokers: await Promise.all(watches.brokers.values()),
      hosts: await Promise.all(watches.hosts.values()),
    };
  };
  return {
    sdkFrom: join(dir, 'x.js'),
    held,
    stop: async () => {
      clearInterval(poll);
      const { brokers, hosts } = await held();
      for (const w of [...hosts, ...brokers]) {
        w.kill();
        await waitForDeath(w, 5_000);
        w.release();
      }
    },
    load: () => import(pathToFileURL(join(sdkDir, 'v1.mjs')).href) as Promise<never>,
    // Lus PENDANT que les processus du faux écrivent : les lignes complètes
    // seulement (complete-lines.ts, #1278).
    received: () => jsonLines<Record<string, unknown>>(record),
    spawned: () => pidLines(pids),
    untilReceived: (count, timeoutMs) =>
      untilLines(record, parseJsonLines<Record<string, unknown>>, count, {
        what: 'requests the fake MXC SDK received',
        timeoutMs,
      }),
    untilSpawned: (count, timeoutMs) =>
      untilLines(pids, parsePidLines, count, {
        what: 'containers the fake MXC SDK started',
        timeoutMs,
      }),
    cleanup: () => {
      // Les veilles se ferment (sans rien tuer : c'est `stop`) ; le dossier part.
      clearInterval(poll);
      for (const w of [...watches.brokers.values(), ...watches.hosts.values()]) {
        void w.then(
          (x) => x.release(),
          () => undefined,
        );
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* laissé au nettoyage de l'OS */
      }
      if (scanFailure) {
        throw new Error(
          `fake MXC SDK: the scan of its pid files met an error, and does not watch what it names: ${scanFailure.message}`,
        );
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
