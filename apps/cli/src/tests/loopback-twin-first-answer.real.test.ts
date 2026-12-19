// loopback-twin-first-answer.real.test.ts — the REAL dashboard answers no
// request before it holds both loopback addresses of its port, in the three
// ways it is launched: `next start`, the package's standalone `server.js`,
// `next dev`.
//
// Next listens on its address BEFORE it calls `register()`, where the dashboard
// takes the other loopback address (src/instrumentation.ts). So 127.0.0.1
// accepts connections for a moment while [::1] is not held yet. Next's
// documented contract (instrumentation.md, Next 16.5): `register` "is called
// **once** when a new Next.js server instance is initiated, and must complete
// before the server is ready to handle requests".
//
// What this test proves on the real server, in a child process the test
// holds. Its WHOLE environment is the one the CLI gives the dashboard, built by
// the CLI's own functions (`buildEnvForWeb`, then `childProcessEnv`, as `up`
// does): the Nodal folder and the database are the test's own, a folder created
// for it and a database on a cluster it starts, migrated by the CLI's
// `runMigrations`. The dashboard's first step (instrumentation-node.ts: the
// folder made private, the master key checked against the database) must pass
// for the rest to be seen, and every case says so. Only the program and its
// arguments are written again here, the three ways `spawnWeb`
// (lib/processes.ts) launches it (spawn-env.test.ts proves the CLI's own):
//   - from the launch, a connection to 127.0.0.1 is tried every 2 ms; the FIRST
//     one it accepts carries the first request, written at its `connect`
//     event, and every other kind of request the dashboard serves follows at
//     once on its own connection: a page, an API route, a built static file,
//     a public file, a WebSocket upgrade. None gets a byte, or is closed,
//     before [::1] is seen accepting (also tried every 2 ms). A production
//     server leaves the upgrade (a path with no WebSocket there) open
//     without a byte, measured in CI: it answers nothing, in that moment or
//     after;
//   - then the same API request gets the same status, type and body by
//     127.0.0.1 and by [::1];
//   - with another program already on [::1], the dashboard exits
//     LOOPBACK_TWIN_IN_USE and none of those requests gets a byte;
//   - the server listens on 127.0.0.1 and [::1] of its port and on no other
//     address of the machine.
// It rests on Next's contract above: a Next update that broke it turns this
// red. Polling bounds the instants to about 2 ms; an answer inside that
// margin reads as an answer before [::1], so the test can only err red.
//
// It needs a build (`next build`, standalone output) and a machine where a
// server and a Postgres cluster may run: it runs in the CI's e2e job
// (NODAL_REAL_WEB_BUILD=1, after the build), skipped everywhere else, and says
// so in its title. It lives next to the launcher, not in apps/web: an app does
// not import another app (dependency-cruiser), and the launcher's functions are
// what it must use.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LOOPBACK_TWIN_EXIT_CODES, probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';
import {
  NODAL_HOME_OVERRIDES,
  NODALAI_HOME_ENV,
  defaultNodalHome,
} from '@nodal-agents/shared/nodal-home';
import { readNodalInstances } from '@nodal-agents/shared/nodal-instances';
import { startRealPostgres, type RealPostgres } from '@nodal-agents/test-kit';

/** apps/web, reached by its path only: no import crosses into another app. */
const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web');
const BUILT = existsSync(join(WEB, '.next', 'BUILD_ID'));
// No IPv6 loopback is the probe's `absent`; any other refusal runs, and fails.
const V6 = (await probeLoopbackAddress('::1', 0)).state !== 'absent';
const ASKED = process.env['NODAL_REAL_WEB_BUILD'] === '1';
// Asked for (the CI step) and unable to run: red, never a green skip.
if (ASKED && !(BUILT && V6)) {
  throw new Error(
    `NODAL_REAL_WEB_BUILD=1 but ${BUILT ? '' : 'no web build (.next/BUILD_ID) '}${V6 ? '' : 'no IPv6 loopback'}: nothing would be proved.`,
  );
}
const RUN = ASKED && BUILT && V6;
const skipped = RUN
  ? ''
  : ' [SKIPPED: needs NODAL_REAL_WEB_BUILD=1, a web build and an IPv6 loopback; runs in the CI e2e job]';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A port free on both loopback addresses. */
async function freePort(): Promise<number> {
  for (;;) {
    const s = createServer();
    const port = await new Promise<number>((r) =>
      s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)),
    );
    await new Promise<void>((r) => s.close(() => r()));
    if ((await probeLoopbackAddress('::1', port)).state === 'free') return port;
  }
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      r(true);
    });
    s.once('error', () => r(false));
  });
}

/**
 * One GET of /api/health, the whole answer: status, content type and body. The
 * Host header is the one a browser sends for `localhost`, whichever address
 * `localhost` resolved to.
 */
function whole(host: string, port: number): Promise<string> {
  return new Promise((done) => {
    const q = request(
      { host, port, path: '/api/health', agent: false, headers: { host: `localhost:${port}` } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () =>
          done(`${res.statusCode} ${String(res.headers['content-type'])} ${body}`),
        );
      },
    );
    q.on('error', (e: NodeJS.ErrnoException) => done(`ERR ${e.code ?? e.message}`));
    q.setTimeout(60_000, () => q.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    q.end();
  });
}

type Form = 'next start' | 'standalone server.js' | 'next dev';

/**
 * What the dashboard is given, built once for the file (`beforeAll`): the
 * CLI's functions, loaded after the test's Nodal folder is set (the CLI reads
 * it when its config module loads), the test's database and its folders.
 */
interface Launcher {
  /** The dashboard's whole environment for `port`, as `up` builds it. */
  readonly envFor: (port: number) => Record<string, string>;
  /** The Nodal folder the dashboard must open: the test's own. */
  readonly home: string;
  /** The user folder the dashboard runs under: the test's own. */
  readonly userHome: string;
}
let launcher: Launcher | null = null;
let cluster: Promise<RealPostgres> | null = null;
/** What the test changed in its own environment, given back in `afterAll`. */
const changedEnv = new Map<string, string | undefined>();

function setOwnEnv(name: string, value: string | undefined): void {
  if (!changedEnv.has(name)) changedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(async () => {
  if (!RUN) return;
  const userHome = mkdtempSync(join(tmpdir(), 'nodal-first-answer-'));
  const home = defaultNodalHome(userHome);
  // The CLI's config module reads the Nodal folder when it loads: set before
  // the import, with every narrower override removed (they would send an entry
  // of the folder elsewhere), and given back in `afterAll`.
  setOwnEnv(NODALAI_HOME_ENV, home);
  for (const variable of Object.values(NODAL_HOME_OVERRIDES)) setOwnEnv(variable, undefined);
  const { buildEnvForWeb, childProcessEnv } = await import('../lib/env.ts');
  const { newInstallConfig } = await import('../lib/config.ts');
  const { runMigrations } = await import('../lib/postgres.ts');
  cluster = startRealPostgres();
  const pg = await cluster;
  await runMigrations(pg.url, { patchVectorAsText: true });
  const config = newInstallConfig({
    ports: { web: await freePort(), runner: await freePort(), postgres: pg.port },
  });
  // The launcher's own environment, as `up` would have it under this user
  // folder: what `childProcessEnv` puts under the dashboard's.
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
  };
  launcher = {
    home,
    userHome,
    envFor: (port) =>
      childProcessEnv(
        base,
        buildEnvForWeb({ ...config, ports: { ...config.ports, web: port } }, pg.url),
      ),
  };
}, 180_000);

// On every path, a failed or cut start included: the cluster is awaited (a
// start still running when its hook was cut is stopped once it ends), then
// stopped; the test's environment is given back; its folder removed.
afterAll(async () => {
  try {
    const pg = await cluster?.catch(() => null);
    await pg?.stop();
  } finally {
    for (const [name, value] of changedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (launcher !== null) rmSync(launcher.userHome, { recursive: true, force: true });
  }
}, 120_000);

/** The dashboard, launched as the CLI launches it (lib/processes.ts spawnWeb, lib/env.ts buildEnvForWeb). */
function launch(form: Form, port: number): { child: ChildProcess; output: () => string } {
  if (launcher === null) throw new Error('the launcher was not built (beforeAll)');
  const env = launcher.envFor(port);
  let child: ChildProcess;
  if (form === 'standalone server.js') {
    const dir = join(WEB, '.next', 'standalone', 'apps', 'web');
    child = spawn(process.execPath, [join(dir, 'server.js')], { cwd: dir, env, windowsHide: true });
  } else {
    const nextBin = createRequire(join(WEB, 'package.json')).resolve('next/dist/bin/next');
    const sub = form === 'next dev' ? 'dev' : 'start';
    child = spawn(process.execPath, [nextBin, sub, '-H', env['HOSTNAME'] ?? ''], {
      cwd: WEB,
      env,
      windowsHide: true,
    });
  }
  let out = '';
  child.stdout?.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr?.on('data', (c: Buffer) => (out += c.toString()));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  cleanups.push(async () => {
    // Through the handle only, never by a number (#841). Asked to stop first:
    // `next dev` serves from a worker of its own, and on SIGTERM it stops that
    // worker and releases the dev lock of this directory; killed outright, it
    // left the worker alive with its port and its lock, and the next `next dev`
    // refused to start (seen in CI). Then killed, if it is still there.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return { child, output: () => out };
}

/** A built file the server serves from `/_next/static`. */
function builtStaticPath(): string {
  const chunks = join(WEB, '.next', 'static', 'chunks');
  const file = existsSync(chunks) ? readdirSync(chunks).find((f) => f.endsWith('.js')) : undefined;
  if (file === undefined) throw new Error(`no built chunk under ${chunks}: nothing to request`);
  return `/_next/static/chunks/${file}`;
}

type Kind = 'page' | 'API route' | 'built static file' | 'public file' | 'WebSocket upgrade';
const KINDS: readonly Kind[] = [
  'page',
  'API route',
  'built static file',
  'public file',
  'WebSocket upgrade',
];

/** The bytes of one request of `kind`, as a browser sends it for `localhost`. */
function requestOf(kind: Kind, port: number): string {
  const host = `Host: localhost:${port}\r\n`;
  const get = (path: string, accept: string): string =>
    `GET ${path} HTTP/1.1\r\n${host}Accept: ${accept}\r\nConnection: close\r\n\r\n`;
  switch (kind) {
    case 'page':
      return get('/', 'text/html');
    case 'API route':
      return get('/api/health', 'application/json');
    case 'built static file':
      return get(builtStaticPath(), '*/*');
    case 'public file':
      return get('/logo-128.png', 'image/png');
    case 'WebSocket upgrade':
      // The dashboard's own WebSocket (the reload socket of `next dev`).
      return (
        `GET /_next/webpack-hmr HTTP/1.1\r\n${host}Connection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
      );
  }
}

interface Outcome {
  readonly kind: Kind;
  /**
   * ms from the launch: the first byte of the answer, or the end of the
   * connection; null when it stayed open without a byte (`NO_ANSWER`).
   */
  readonly at: number | null;
  /** The first line received; empty when the connection ended without a byte. */
  readonly head: string;
  readonly error: string | null;
}

/** A connection to `host:port`, or null when it is refused. */
function tryConnect(host: string, port: number): Promise<Socket | null> {
  return new Promise((done) => {
    const s = connect({ host, port });
    s.once('connect', () => done(s));
    s.once('error', () => done(null));
  });
}

/** Writes `bytes` on `socket`; resolves at the first byte back or at its end. */
function send(socket: Socket, kind: Kind, bytes: string, t0: number): Promise<Outcome> {
  return new Promise((done) => {
    let settled = false;
    let error: string | null = null;
    const finish = (head: string): void => {
      if (settled) return;
      settled = true;
      done({ kind, at: Math.round(performance.now() - t0), head, error });
      socket.destroy();
    };
    socket.once('data', (c: Buffer) => finish(c.toString('latin1').split('\r\n')[0] ?? ''));
    socket.once('error', (e: NodeJS.ErrnoException) => {
      error = e.code ?? e.message;
    });
    socket.once('close', () => finish(''));
    socket.setTimeout(120_000, () => {
      error = 'TIMEOUT';
      finish('');
    });
    socket.write(bytes);
  });
}

/**
 * From the launch: every 2 ms a connection to 127.0.0.1 is tried, and the
 * first one accepted carries the page request; every other kind follows at
 * once, each on its own connection. Meanwhile (when `watchV6`), every 2 ms a
 * connection to [::1] is tried, and the first instant it accepts is noted.
 * Returns once every request has its outcome and [::1] was seen, or the
 * server exited.
 */
async function requestsInTheWindow(
  child: ChildProcess,
  port: number,
  watchV6: boolean,
): Promise<{ v4: number | null; v6: number | null; outcomes: Outcome[] }> {
  const t0 = performance.now();
  const deadline = t0 + 240_000;
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 2));
  let v6: number | null = null;
  const v6Watch = (async (): Promise<void> => {
    while (watchV6 && v6 === null && performance.now() < deadline && !exited()) {
      if (await accepts('::1', port)) v6 = Math.round(performance.now() - t0);
      else await pause();
    }
  })();
  let first: Socket | null = null;
  let v4: number | null = null;
  while (first === null && performance.now() < deadline && !exited()) {
    first = await tryConnect('127.0.0.1', port);
    if (first !== null) v4 = Math.round(performance.now() - t0);
    else await pause();
  }
  if (first === null) {
    await v6Watch;
    return { v4, v6, outcomes: [] };
  }
  const sockets: Socket[] = [first];
  const [firstKind, ...others] = KINDS;
  const sends = [
    send(first, firstKind!, requestOf(firstKind!, port), t0),
    ...others.map(async (kind): Promise<Outcome> => {
      const s = await tryConnect('127.0.0.1', port);
      if (s === null) {
        return { kind, at: Math.round(performance.now() - t0), head: '', error: 'REFUSED' };
      }
      sockets.push(s);
      return send(s, kind, requestOf(kind, port), t0);
    }),
  ];
  // A request the server keeps open without a byte (a production server
  // leaves an upgrade on a path that has no WebSocket that way) is not waited
  // for forever: once every HTTP request has its outcome and [::1] was seen,
  // or the server exited, it gets 5 s more, then reads as never answered
  // (`at: null`). It answered nothing in the window either way.
  const settled = (async (): Promise<void> => {
    await Promise.all(sends.filter((_, i) => KINDS[i] !== 'WebSocket upgrade'));
    await v6Watch;
    await new Promise((r) => setTimeout(r, 5_000));
  })();
  const outcomes = await Promise.all(
    sends.map((p, i) =>
      Promise.race([
        p,
        settled.then((): Outcome => ({ kind: KINDS[i]!, at: null, head: '', error: 'NO_ANSWER' })),
      ]),
    ),
  );
  for (const s of sockets) s.destroy();
  await v6Watch;
  return { v4, v6, outcomes };
}

/** Every non-loopback address of this machine. */
function machineAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a !== undefined && !a.internal && !a.address.startsWith('fe80'))
    .map((a) => a!.address);
}

const FORMS: Form[] = ['next start', 'standalone server.js', 'next dev'];

describe.skipIf(!RUN)(
  `the real dashboard answers only once it holds both loopback addresses${skipped} @cap:installer-et-demarrer/moteur`,
  () => {
    it("the folder it opens is the one the launcher gives it: the test's own, never the machine's", async () => {
      const port = await freePort();
      const { child, output } = launch('next start', port);
      const seen = await requestsInTheWindow(child, port, true);
      expect(output()).not.toContain('The dashboard did not start');
      expect(seen.v6, output()).not.toBeNull();
      const { home, userHome } = launcher!;
      // Its first step created the master key in the test's folder (no key, a
      // database that holds no secret), and declared that folder, and only it,
      // in the registry of the user folder it runs under.
      expect(existsSync(join(home, 'secrets.key')), output()).toBe(true);
      expect(readNodalInstances(userHome).map((r) => r.home)).toEqual([home]);
    }, 300_000);

    for (const form of FORMS) {
      it(`${form}: no kind of request is answered before [::1] answers, and it listens on the two loopback addresses only`, async () => {
        const port = await freePort();
        const { child, output } = launch(form, port);
        const seen = await requestsInTheWindow(child, port, true);
        console.warn(`[first-answer] ${form} ${JSON.stringify(seen)}`);
        expect(output()).not.toContain('The dashboard did not start');
        expect(child.exitCode, output()).toBeNull();
        expect(seen.v4, output()).not.toBeNull();
        expect(seen.v6, output()).not.toBeNull();
        expect(seen.outcomes.map((o) => o.kind)).toEqual(KINDS);
        // Every HTTP request is answered, with a status line.
        for (const o of seen.outcomes.filter((x) => x.kind !== 'WebSocket upgrade')) {
          expect(o.head, `${o.kind} ${output()}`).toMatch(/^HTTP\/1\.1 \d{3} /);
        }
        // Nothing, not a byte and not a close, before [::1] accepted. An
        // upgrade left open without a byte (`at: null`) answered nothing.
        const early = seen.outcomes.filter((o) => o.at !== null && o.at < seen.v6!);
        expect(early, output()).toEqual([]);
        expect(output()).toContain(
          `[loopback-twin] web LOOPBACK_TWIN_HELD [::1]:${port} -> 127.0.0.1:${port}`,
        );
        // The same request by the two addresses `localhost` can resolve to:
        // the same answer, status, type and body, not merely an answer.
        const byV4 = await whole('127.0.0.1', port);
        const byV6 = await whole('::1', port);
        console.warn(`[first-answer] ${form} by 127.0.0.1: ${byV4} | by [::1]: ${byV6}`);
        expect(byV4, output()).toMatch(/^\d{3} \S/);
        expect(byV6, output()).toBe(byV4);
        for (const address of machineAddresses()) {
          expect(await accepts(address, port), `${address}:${port}`).toBe(false);
        }
      }, 300_000);

      it(`${form}: with another program on [::1], it exits LOOPBACK_TWIN_IN_USE and answers no request`, async () => {
        const port = await freePort();
        const squatter = createServer((c) => c.end('squatter\n'));
        await new Promise<void>((r) =>
          squatter.listen({ host: '::1', port, ipv6Only: true }, () => r()),
        );
        cleanups.push(() => new Promise<void>((r) => squatter.close(() => r())));
        const { child, output } = launch(form, port);
        const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
        const seen = await requestsInTheWindow(child, port, false);
        const code = await exited;
        console.warn(`[first-answer] ${form} squatted ${JSON.stringify(seen)} exit=${code}`);
        // Its first step passed: the exit is the twin's, never the start's.
        expect(output()).not.toContain('The dashboard did not start');
        expect(code, output()).toBe(LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_IN_USE);
        // The window was open (127.0.0.1 accepted) and the requests were sent
        // in it: none got a byte.
        expect(seen.v4, output()).not.toBeNull();
        expect(seen.outcomes.map((o) => o.kind)).toEqual(KINDS);
        expect(
          seen.outcomes.filter((o) => o.head !== ''),
          output(),
        ).toEqual([]);
        expect(output()).toContain(`[loopback-twin] web LOOPBACK_TWIN_IN_USE [::1]:${port}`);
      }, 300_000);
    }
  },
);
