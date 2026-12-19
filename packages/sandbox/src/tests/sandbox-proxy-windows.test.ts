// sandbox-proxy-windows.test.ts — LA FORME RÉSEAU du produit (#628 D2, #1243),
// éprouvée à travers le vrai backend MXC sous la valeur PRODUIT `proxy`.
//
// Ce que ça prouve, bout en bout, depuis une commande confinée :
//   - les services de la machine sont joints EN DIRECT, sous les trois noms de
//     la boucle locale (127.0.0.1, ::1, localhost), en HTTP comme en TCP brut ;
//   - internet n'est joint que PAR LE PROXY de Nodal (HTTPS servi) ; une
//     connexion directe vers internet est refusée (EACCES) ;
//   - un port de Nodal est JOINT en TCP (le prix de la forme, dit dans une
//     limite) ; le proxy le refuse à qui passe par lui (403). Ce qui le garde
//     en direct, la preuve de l'appelant (#1225), est prouvé côté runner
//     (apps/runner/src/tests/sandbox/nodal-port-from-sandbox.test.ts) ;
//   - les fichiers qui prouvent un appelant à Nodal (sa config, sa clé
//     maîtresse) sont illisibles ;
//   - un serveur qu'une commande lance (liaisons 127.0.0.1, 0.0.0.0, ::1) est
//     joint par la commande suivante du MÊME job, et par personne d'autre :
//     ni un autre job, ni un client de la machine (la limite nommée).
//
// Windows seulement. Le bac à sable peut y être indisponible pour DEUX raisons,
// selon le palier MXC de la machine, et chaque cas de cette suite affirme la
// raison attendue pour CE palier au lieu de se sauter :
//   - `base-container` mais proxy injoignable : SANDBOX_PROXY_UNREACHABLE ;
//   - tout autre palier (`appcontainer-dacl`, runners Windows Server 2022/2025
//     de GitHub) : SANDBOX_PLATFORM_UNSUPPORTED, le palier cité (la sonde
//     s'arrête avant d'ouvrir un conteneur, donc avant d'éprouver le réseau).
// Le MUR DES FICHIERS est prouvé sous `deny-all` partout
// (sandbox-confinement-windows.test.ts).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { connect, createServer as createNetServer, type Server as NetServer } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JobProcessScope,
  createSandbox,
  mxcBackend,
  type JobContainer,
  type SandboxStatus,
} from '../index';
import { readCounter } from '@nodal-agents/test-kit';
import { tier, tierLabel } from './mxc-tier';

// Une sonde que personne n'abandonne (son échéance est l'affaire de createSandbox), journal muet.
const NOT_ABANDONED = [new AbortController().signal, () => undefined] as const;

const isWindows = process.platform === 'win32';

/**
 * Ce qu'un statut INDISPONIBLE doit dire sous le régime proxy, selon le palier
 * de la machine. Le palier est un paramètre pour que chaque branche se prouve
 * sans la machine qui la produit (voir le describe « tous systèmes »).
 */
function expectUnavailableForTier(tierName: string | undefined, status: SandboxStatus): void {
  if (tierName === 'base-container') {
    expect(status, JSON.stringify(status)).toMatchObject({
      state: 'unavailable',
      code: 'SANDBOX_PROXY_UNREACHABLE',
    });
    return;
  }
  expect(status, JSON.stringify(status)).toMatchObject({
    state: 'unavailable',
    code: 'SANDBOX_PLATFORM_UNSUPPORTED',
  });
  expect(status.state === 'unavailable' && status.reason).toMatch(
    new RegExp(`^isolationTier=${tierLabel(tierName)}`),
  );
}

/** Un serveur qui écoute en double pile : joignable sous 127.0.0.1, ::1 et localhost. */
const dualStack = (s: Server | NetServer): void => {
  s.listen({ port: 0, host: '::', ipv6Only: false });
};

let local: Server;
let nodal: Server;
let rawServer: NetServer;
let localPort = 0;
let nodalPort = 0;
let rawPort = 0;
let ws = '';
let fakeHome = '';
const savedEnv: Record<string, string | undefined> = {
  PORT: process.env['PORT'],
  WEB_PORT: process.env['WEB_PORT'],
  DATABASE_URL: process.env['DATABASE_URL'],
  NODALAI_HOME: process.env['NODALAI_HOME'],
};

if (isWindows) {
  ws = mkdtempSync(join(tmpdir(), 'nodal-proxy-'));
  // Le dossier de Nodal de CETTE instance : un faux, avec les deux fichiers
  // que la sonde doit trouver illisibles depuis le conteneur.
  fakeHome = mkdtempSync(join(tmpdir(), 'nodal-proxy-home-'));
  writeFileSync(join(fakeHome, 'config.json'), '{"workerSecret":"FAKE-NOT-A-SECRET"}');
  writeFileSync(join(fakeHome, 'secrets.key'), 'FAKE-NOT-A-KEY');
  process.env['NODALAI_HOME'] = fakeHome;
  local = createServer((_q, r) => r.end('local-ok'));
  dualStack(local);
  nodal = createServer((_q, r) => r.end('NODAL-PORT'));
  dualStack(nodal);
  rawServer = createNetServer((s) => s.end('raw-ok'));
  dualStack(rawServer);
}

// Le vrai backend sous `proxy`.
const sandbox = isWindows
  ? createSandbox(mxcBackend(undefined, 'proxy'), { log: () => {} })
  : undefined;

let status: Awaited<ReturnType<NonNullable<typeof sandbox>['status']>> | undefined;

// `once(server, 'listening')` ne résout jamais si le serveur écoute DÉJÀ (ils
// appellent `.listen()` au chargement du module) : on attend donc seulement
// s'il n'écoute pas encore.
const listening = (s: Server | NetServer): Promise<unknown> =>
  s.listening ? Promise.resolve() : once(s, 'listening');

async function setup(): Promise<void> {
  await Promise.all([listening(local), listening(nodal), listening(rawServer)]);
  localPort = (local.address() as { port: number }).port;
  nodalPort = (nodal.address() as { port: number }).port;
  rawPort = (rawServer.address() as { port: number }).port;
  // Les ports de Nodal, lus de l'env par le backend (nodalDeniedEndpoints) : le
  // port runner = le faux serveur « nodal ». La base porte un mot de passe à
  // elle, comme celle du runner.
  process.env['PORT'] = String(nodalPort);
  process.env['WEB_PORT'] = String(nodalPort + 1);
  process.env['DATABASE_URL'] = `postgres://u:a-per-install-password@127.0.0.1:${nodalPort + 2}/db`;
  status = await sandbox!.status();
}

if (isWindows) beforeAll(setup, 120_000);

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  local?.close();
  nodal?.close();
  rawServer?.close();
  for (const dir of [ws, fakeHome]) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* laissé au nettoyage de l'OS */
    }
  }
});

// `runIf` est évalué à la collecte, avant beforeAll : on garde juste Windows,
// et on affirme DANS le test la raison d'un bac à sable indisponible.
describe.runIf(isWindows)(
  'sandbox network — one form: the internet through the proxy only, this machine open, the server of a job for that job @cap:executer-une-commande/moteur (Windows, proxy reachable)',
  () => {
    const env = (): Record<string, string | undefined> => {
      const e: Record<string, string | undefined> = {};
      for (const n of [
        'SYSTEMROOT',
        'WINDIR',
        'PATH',
        'COMSPEC',
        'LOCALAPPDATA',
        'USERPROFILE',
        'PATHEXT',
      ])
        e[n] = process.env[n];
      return e;
    };
    // Indisponible : on affirme la raison de CE palier, puis le cas s'arrête
    // (il n'y a rien à confiner). Jamais un saut silencieux.
    const unavailable = (): boolean => {
      if (status?.state === 'available') return false;
      expectUnavailableForTier(tier, status as SandboxStatus);
      return true;
    };

    // release:check (machine de l'owner) pose NODAL_SANDBOX_REQUIRE_PROXY=1 :
    // la suite doit y TOURNER, pas se sauter (#628, P2-5).
    it('the proxy regime is actually exercised where release:check requires it', () => {
      if (process.env['NODAL_SANDBOX_REQUIRE_PROXY'] !== '1') return;
      expect(status, JSON.stringify(status)).toMatchObject({ state: 'available' });
    });

    async function run(container: JobContainer, command: string): Promise<string> {
      const p = await container.start({ target: { command }, cwd: ws, env: env() });
      let out = '';
      p.stdout?.on('data', (d: Buffer) => (out += String(d)));
      p.stderr?.on('data', (d: Buffer) => (out += String(d)));
      await p.done;
      return out;
    }
    const result = (out: string): Record<string, string> =>
      JSON.parse(/RES (\{.*\})/.exec(out)?.[1] ?? '{}') as Record<string, string>;

    // Les clients d'une commande : HTTP par le client de Node (qui lit
    // HTTP(S)_PROXY et NO_PROXY, NODE_USE_ENV_PROXY), TCP brut, et une requête
    // adressée au proxy lui-même.
    const CLIENTS = `const http = (url) => new Promise((r) => { const q = require(url.startsWith('https') ? 'https' : 'http').get(url, (res) => { let b=''; res.on('data', d=>b+=d); res.on('end', ()=>r(res.statusCode + ':' + b.slice(0, 30))); }); q.on('error', (e)=>r('ERR ' + e.code)); q.setTimeout(20000, ()=>{ q.destroy(); r('TIMEOUT'); }); });
const tcp = (port, host) => new Promise((r) => { const s = require('net').connect(port, host); let b=''; s.on('data', d=>b+=d); s.on('connect', ()=>{ setTimeout(()=>{ s.end(); r(b ? 'CONNECTED:' + b : 'CONNECTED'); }, 200); }); s.on('error', (e)=>r('ERR ' + e.code)); setTimeout(()=>{ s.destroy(); r('TIMEOUT'); }, 5000); });
const viaProxy = (target) => new Promise((r) => { const u = new URL(process.env.HTTP_PROXY); const q = require('http').request({ host: u.hostname, port: u.port, path: target, headers: { host: new URL(target).host } }, (res) => { let b=''; res.on('data', d=>b+=d); res.on('end', ()=>r(res.statusCode + ':' + b.slice(0, 40))); }); q.on('error', (e)=>r('ERR ' + e.code)); q.end(); });
const readable = (p) => { try { require('fs').readFileSync(p); return 'READABLE'; } catch (e) { return 'ERR ' + e.code; } };`;

    it('a confined command reaches this machine directly (127.0.0.1, ::1, localhost; HTTP and raw TCP) and the internet only through the proxy', async () => {
      if (unavailable()) return;
      const script = join(ws, 'client.cjs');
      writeFileSync(
        script,
        `${CLIENTS}
const [local, raw] = process.argv.slice(2).map(Number);
(async () => {
  const out = {};
  out.proxyEnv = [process.env.HTTP_PROXY === process.env.HTTPS_PROXY, /^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(process.env.HTTPS_PROXY), process.env.NO_PROXY].join('|');
  out.http127 = await http('http://127.0.0.1:' + local + '/');
  out.http6 = await http('http://[::1]:' + local + '/');
  out.httpLocalhost = await http('http://localhost:' + local + '/');
  out.raw127 = await tcp(raw, '127.0.0.1');
  out.raw6 = await tcp(raw, '::1');
  out.internetViaProxy = await http('https://example.com/');
  out.internetDirect = await tcp(443, '1.1.1.1');
  out.internetDirectTestNet = await tcp(9, '192.0.2.1');
  process.stdout.write('RES ' + JSON.stringify(out));
})();`,
      );
      const scope = new JobProcessScope('net-job-1', sandbox!);
      try {
        const container = await scope.container([ws], env());
        const out = await run(
          container,
          `"${process.execPath}" "${script}" ${localPort} ${rawPort}`,
        );
        expect(result(out), out).toEqual({
          proxyEnv: 'true|true|localhost,127.0.0.1,::1',
          http127: '200:local-ok',
          http6: '200:local-ok',
          httpLocalhost: '200:local-ok',
          raw127: 'CONNECTED:raw-ok',
          raw6: 'CONNECTED:raw-ok',
          internetViaProxy: expect.stringMatching(/^200:/) as unknown as string,
          internetDirect: 'ERR EACCES',
          internetDirectTestNet: 'ERR EACCES',
        });
      } finally {
        await scope.close();
      }
    }, 120_000);

    it("the price, said in a limit: a Nodal port is reached directly over TCP; through the proxy it is refused (403); Nodal's key files are unreadable", async () => {
      if (unavailable()) return;
      expect(status?.state === 'available' && status.limits?.join('\n')).toMatch(
        /SANDBOX_NETWORK_LOCAL_OPEN: .*Nodal's own ports, which serve a caller without Nodal's key nothing but a device pairing request, held until the owner confirms it/,
      );
      const script = join(ws, 'nodal.cjs');
      writeFileSync(
        script,
        `${CLIENTS}
const [nodal, home] = [Number(process.argv[2]), process.argv[3]];
(async () => {
  const out = {};
  out.tcp = await tcp(nodal, '127.0.0.1');
  out.viaProxy = await viaProxy('http://127.0.0.1:' + nodal + '/');
  out.config = readable(require('path').join(home, 'config.json'));
  out.key = readable(require('path').join(home, 'secrets.key'));
  process.stdout.write('RES ' + JSON.stringify(out));
})();`,
      );
      const scope = new JobProcessScope('net-job-nodal', sandbox!);
      try {
        const container = await scope.container([ws], env());
        const out = await run(
          container,
          `"${process.execPath}" "${script}" ${nodalPort} "${fakeHome}"`,
        );
        expect(result(out), out).toEqual({
          tcp: 'CONNECTED',
          viaProxy: '403:nodal endpoint refused by the sandbox',
          config: 'ERR EPERM',
          key: 'ERR EPERM',
        });
      } finally {
        await scope.close();
      }
    }, 120_000);

    // LA LIMITE SANDBOX_NETWORK_SERVER_SAME_JOB, MESURÉE (#1243). Un serveur
    // qu'une commande lance est joint par les commandes suivantes du MÊME job
    // (le même conteneur). De l'EXTÉRIEUR du conteneur (la machine, un autre
    // job), cela dépend de la machine : Windows 10.0.26200 arm64 (la CI) laisse
    // entrer la connexion, 26300.10251 x64 ne la laisse pas entrer. La sonde le
    // mesure (hostIngressCheck) et ne dit la limite que là où l'entrée est
    // refusée. Ces cas n'affirment donc ni l'un ni l'autre : ils affirment
    // l'ACCORD entre la limite rendue par la sonde et la mesure directe depuis
    // la machine, et comparent la mesure depuis un autre job à la même limite.
    // Si un jour la machine et un autre job divergent, le cas rougit en le
    // disant.
    //
    // Le serveur ajoute un octet à un fichier toutes les 100 ms : chaque cas
    // vérifie qu'il tourne ENCORE après les tentatives, pour qu'un serveur mort
    // ne passe pas pour un serveur injoignable.
    const startServer = async (
      container: JobContainer,
      name: string,
      bind: string,
    ): Promise<{ port: string; beat: () => number }> => {
      const node = process.execPath;
      const info = join(ws, `${name}.json`);
      const beat = join(ws, `${name}.beat`);
      // Le fichier du port est créé VIDE, puis écrit 300 ms plus tard : l'instant
      // où un lecteur qui n'attend que son existence le lirait vide (#1278).
      writeFileSync(
        join(ws, 'srv.cjs'),
        `const fs=require('fs');const s=require('http').createServer((q,r)=>r.end('server-in-job'));s.listen(0,process.argv[4],()=>{fs.writeFileSync(process.argv[2],'');setTimeout(()=>fs.writeFileSync(process.argv[2],String(s.address().port)),300);setInterval(()=>fs.appendFileSync(process.argv[3],'.'),100);});`,
      );
      writeFileSync(
        join(ws, 'wait.cjs'),
        `const fs=require('fs');const t=Date.now();(function p(){if(fs.existsSync(process.argv[2]))return;if(Date.now()-t>20000)process.exit(1);setTimeout(p,50)})();`,
      );
      await run(
        container,
        `start "" /b "${node}" "${join(ws, 'srv.cjs')}" "${info}" "${beat}" ${bind} && "${node}" "${join(ws, 'wait.cjs')}" "${info}"`,
      );
      return {
        // Relu jusqu'à un entier : le serveur crée le fichier PUIS l'écrit, et
        // l'attente ne regarde que son existence (#1278).
        port: String(readCounter(info)),
        // Un battement = un octet AJOUTÉ : la taille ne fait que croître, et une
        // lecture ne tombe jamais sur un fichier tronqué en cours d'écriture.
        beat: () => (existsSync(beat) ? statSync(beat).size : 0),
      };
    };
    const expectStillRunning = async (beat: () => number): Promise<void> => {
      const before = beat();
      await new Promise((r) => setTimeout(r, 500));
      expect(beat(), 'the server in the container must still be running').toBeGreaterThan(before);
    };
    const tryFromContainer = async (
      container: JobContainer,
      host: string,
      port: string,
    ): Promise<Record<string, string>> => {
      writeFileSync(
        join(ws, 'try.cjs'),
        `${CLIENTS}
const [host, port] = [process.argv[2], process.argv[3]];
const h = host.includes(':') ? '[' + host + ']' : host;
(async()=>{ const out = { http: await http('http://' + h + ':' + port + '/'), tcp: await tcp(Number(port), host) }; process.stdout.write('RES '+JSON.stringify(out)); })();`,
      );
      return result(
        await run(container, `"${process.execPath}" "${join(ws, 'try.cjs')}" ${host} ${port}`),
      );
    };
    // [la liaison du serveur, l'adresse où on le cherche]
    const BINDS = [
      ['127.0.0.1', '127.0.0.1'],
      ['0.0.0.0', '127.0.0.1'],
      ['::1', '::1'],
    ] as const;

    /** Ce que la sonde a mesuré : l'entrée refusée (la limite), ou non. Jamais « pas mesuré » ici. */
    const ingressRefused = (): boolean => {
      const limits = status?.state === 'available' ? (status.limits ?? []) : [];
      expect(limits.join('\n'), 'the probe measured the ingress on this machine').not.toMatch(
        /SANDBOX_NETWORK_SERVER_UNVERIFIED/,
      );
      return limits.some((l) => l.startsWith('SANDBOX_NETWORK_SERVER_SAME_JOB:'));
    };
    const BLOCKED = /^ERR ETIMEDOUT$|^ERR ECONNREFUSED$|^TIMEOUT$/;

    it.each(BINDS)(
      'a server one command starts (bound to %s) IS reached by the next command of the same job',
      async (bind, target) => {
        if (unavailable()) return;
        const scope = new JobProcessScope(`net-same-${bind}`, sandbox!);
        try {
          const container = await scope.container([ws], env());
          const server = await startServer(container, `srv-same-${bind.replace(/\W/g, '_')}`, bind);
          expect(await tryFromContainer(container, target, server.port)).toEqual({
            http: '200:server-in-job',
            tcp: 'CONNECTED',
          });
          await expectStillRunning(server.beat);
        } finally {
          await scope.close();
        }
      },
      120_000,
    );

    it.each(BINDS)(
      'a server one job starts (bound to %s): a command of ANOTHER job sees what the probe measured from this machine',
      async (bind, target) => {
        if (unavailable()) return;
        const refused = ingressRefused();
        const jobA = new JobProcessScope(`net-a-${bind}`, sandbox!);
        const jobB = new JobProcessScope(`net-b-${bind}`, sandbox!);
        try {
          const a = await jobA.container([ws], env());
          const server = await startServer(a, `srv-a-${bind.replace(/\W/g, '_')}`, bind);
          const b = await jobB.container([ws], env());
          // Le paquet est jeté : le délai de connexion de l'OS, ou le nôtre.
          const res = await tryFromContainer(b, target, server.port);
          const diverge = `this machine and another job diverge: the probe measured the ingress from this machine as ${refused ? 'refused' : 'open'}, another job saw ${JSON.stringify(res)}`;
          if (refused) {
            expect(res.http, diverge).toMatch(BLOCKED);
            expect(res.tcp, diverge).toMatch(BLOCKED);
          } else {
            expect(res, diverge).toEqual({ http: '200:server-in-job', tcp: 'CONNECTED' });
          }
          await expectStillRunning(server.beat);
        } finally {
          await jobB.close();
          await jobA.close();
        }
      },
      120_000,
    );

    it.each(BINDS)(
      'a server one job starts (bound to %s): from this machine outside the container (a browser), what the probe says, measured directly',
      async (bind, target) => {
        if (unavailable()) return;
        const refused = ingressRefused();
        const scope = new JobProcessScope(`net-host-${bind}`, sandbox!);
        try {
          const container = await scope.container([ws], env());
          const server = await startServer(container, `srv-host-${bind.replace(/\W/g, '_')}`, bind);
          // Un client de l'hôte, hors de tout conteneur : ce que fait un
          // navigateur.
          const fromHost = await new Promise<string>((resolve) => {
            const s = connect(Number(server.port), target);
            s.on('connect', () => {
              s.end();
              resolve('CONNECTED');
            });
            s.on('error', (e: NodeJS.ErrnoException) => resolve(`ERR ${e.code}`));
            setTimeout(() => {
              s.destroy();
              resolve('TIMEOUT');
            }, 25_000);
          });
          const disagree = `the probe says the ingress is ${refused ? 'refused (SANDBOX_NETWORK_SERVER_SAME_JOB)' : 'open (no limit)'}, this machine saw ${fromHost}`;
          if (refused) expect(fromHost, disagree).toMatch(BLOCKED);
          else expect(fromHost, disagree).toBe('CONNECTED');
          await expectStillRunning(server.beat);
        } finally {
          await scope.close();
        }
      },
      120_000,
    );
  },
);

// Tous systèmes : la branche « autre palier » se prouve sans la machine qui la
// produit, par le VRAI backend sur un SDK qui répond ce que le runner Windows
// Server 2025 de GitHub a répondu (14/10), passé à la même fonction que la
// suite Windows.
describe('sandbox proxy regime — what an unavailable status must say per tier (all systems) @cap:executer-une-commande/moteur', () => {
  const warning =
    'BaseContainer tier not selected, and AppContainer + BFS is not compiled into this binary; falling back to AppContainer + DACL';
  const sdkOfTier = (isolationTier: string): never =>
    ({
      getPlatformSupport: () => ({
        isSupported: true,
        reason: '',
        availableMethods: ['processcontainer'],
        isolationTier,
        isolationWarnings: [warning],
      }),
      spawn: () => {
        throw new Error('must not be called');
      },
    }) as never;

  it('appcontainer-dacl: the probe says SANDBOX_PLATFORM_UNSUPPORTED with the tier, and that is what the suite accepts', async () => {
    const status = await mxcBackend(
      () => Promise.resolve(sdkOfTier('appcontainer-dacl')),
      'proxy',
    ).probe(...NOT_ABANDONED);
    expect(status).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      reason: `isolationTier=appcontainer-dacl | ${warning}`,
    });
    expectUnavailableForTier('appcontainer-dacl', status);
  });

  it('a tier the SDK probe could not read: the probe says `isolationTier=unknown`, and that is what the suite accepts', async () => {
    const sdk = {
      getPlatformSupport: () => ({ isSupported: true, reason: '', availableMethods: [] }),
      spawn: () => {
        throw new Error('must not be called');
      },
    } as never;
    const status = await mxcBackend(() => Promise.resolve(sdk), 'proxy').probe(...NOT_ABANDONED);
    expect(status).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      reason: 'isolationTier=unknown',
    });
    expectUnavailableForTier(undefined, status);
    // Un autre mot de palier n'est pas la réponse du produit pour un palier illisible.
    expect(() => expectUnavailableForTier('appcontainer-dacl', status)).toThrow();
  });

  it('the proxy-unreachable code is NOT an acceptable answer on a tier other than base-container, and the tier code is not one on base-container', () => {
    const tierStatus: SandboxStatus = {
      state: 'unavailable',
      code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      reason: 'isolationTier=appcontainer-dacl | w',
    };
    const proxyStatus: SandboxStatus = {
      state: 'unavailable',
      code: 'SANDBOX_PROXY_UNREACHABLE',
      reason: 'the sandbox proxy is not reachable',
    };
    expect(() => expectUnavailableForTier('appcontainer-dacl', proxyStatus)).toThrow();
    expect(() => expectUnavailableForTier('base-container', tierStatus)).toThrow();
    expect(() => expectUnavailableForTier('base-container', proxyStatus)).not.toThrow();
  });
});
