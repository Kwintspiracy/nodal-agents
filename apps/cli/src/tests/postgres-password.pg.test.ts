// postgres-password.pg.test.ts — the embedded database gets the install's
// password before it is created, and `up` stops when it cannot set it.
//
// Every case runs the REAL `nodal-agents up` (`src/index.ts up`, through tsx)
// in a child process, against a REAL embedded cluster, in a temporary
// NODALAI_HOME with a temporary user profile (the per-user instance registry
// lives under it). Ports are given by the system, never the local install's.
// What is asserted is read from the outside: config.json on disk, a
// login attempt on the cluster's port, the postmaster's own lockfile, whether
// the runner and web ports are listening, the launcher's exit code.
//
// The states a start can find, given the write order of `up` (password written
// to config.json first, then the cluster created or its role moved):
//   1. no password in config.json, no cluster ............ a fresh install
//   2. a password in config.json, no cluster ............. cut after the write, before initdb
//   3. no password in config.json, role on the shipped one  an install created before the fix
//   4. a password in config.json, role on the shipped one  cut after the write, before ALTER ROLE
//   5. a password in config.json, role on it ............. cut after ALTER ROLE
// Each one is started here, and the next start must open the database with
// the password config.json holds — never with the shipped one.
//
// And what could break that order from outside one start: two starts at the
// same moment (the start lock, lib/start-lock.ts), a lock left by a start that
// died, and `init` rewriting config.json over an install that already has its
// database.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  installedPorts,
  pickFreePort,
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
} from '@nodal-agents/test-kit';
import { createClient } from '@nodal-agents/db';
import { nodalInstancesDir } from '@nodal-agents/shared/nodal-instances';
import {
  LEGACY_PG_PASSWORD,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
  stopCluster as stopTheCluster,
} from '../lib/postgres.ts';
import { isPortBindable } from '../lib/ports.ts';
import { stopTestCluster } from './cluster-probe.ts';
import { cutDue } from './launcher-race-cut.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const lockFixture = fileURLToPath(
  new URL('./fixtures/hold-start-lock.fixture.ts', import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), 'nodal-pg-password-'));
const pgCtl = await resolvePgCtl();

/**
 * The pid written in an install's start lock (lib/start-lock.ts), or null when
 * there is none. Read as a file, without importing the lock module, so that
 * this file also runs on sources that do not have it: that is how its cases
 * were seen red first.
 */
function lockHolderPid(install: Install): number | null {
  const file = join(install.home, 'start.lock');
  if (!existsSync(file)) return null;
  return (JSON.parse(readFileSync(file, 'utf-8')) as { pid: number }).pid;
}

interface Ports {
  web: number;
  runner: number;
  postgres: number;
}

interface Install {
  home: string;
  dataDir: string;
  /** The ports this test picked, written to config.json by `writeInstallConfig`. */
  picked: Ports;
  /**
   * The ports the install USES: config.json's once it exists, which `up` may
   * have moved (its port-rotation guard), and which `runUps` moves off a port
   * another process holds. The test follows them.
   */
  readonly ports: Ports;
}

/** Every install this file made, so that `afterAll` can prove its cluster is gone. */
const installs: Install[] = [];

/**
 * What a failed case leaves to read (#1297): every `up` it launched, with what
 * it said and how it ended, and the logs of every install it made (the
 * launcher's and the cluster's own, under `<home>/logs`). Printed only when
 * the case fails, before `afterAll` removes the folders: a red that cannot be
 * explained is a red nobody can fix.
 */
const launchedThisCase: { home: string; pid: number; launched: Launched }[] = [];
let installsBeforeCase = 0;

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function caseDiagnostic(): string {
  const parts: string[] = ['==== DIAGNOSTIC of the failed case (#1297) ===='];
  for (const { home, pid, launched } of launchedThisCase) {
    parts.push(
      `---- up pid=${pid} in ${home}, exit ${String(launched.exitCode())} ----`,
      launched.output(),
    );
  }
  for (const install of installs.slice(installsBeforeCase)) {
    for (const file of filesUnder(join(install.home, 'logs'))) {
      const text = readFileSync(file, 'utf8').split('\n');
      parts.push(
        `---- ${file} (last ${Math.min(text.length, 300)} lines) ----`,
        text.slice(-300).join('\n'),
      );
    }
  }
  return parts.join('\n');
}

beforeEach(({ onTestFailed }) => {
  launchedThisCase.length = 0;
  installsBeforeCase = installs.length;
  onTestFailed(() => {
    console.error(caseDiagnostic());
  });
});

/**
 * The folder is removed only once no postmaster of ours runs out of it:
 * stopped if one is left, and checked, never assumed. One still alive leaves
 * the folder in place and fails the file loudly, naming it.
 */
afterAll(async () => {
  const survivors: string[] = [];
  for (const install of installs) {
    if (!(await stopCluster(install))) survivors.push(install.dataDir);
  }
  if (survivors.length > 0) {
    throw new Error(`postmaster still running, folder left in place: ${survivors.join(', ')}`);
  }
  rmSync(root, { recursive: true, force: true });
}, 120_000);

/**
 * Stop the postmaster its lockfile names, if any, through the one stop
 * (`stopCluster`); true when none is left running. Never a kill by number
 * (#841): a postmaster that outlives it is reported, and its folder kept, by
 * the callers.
 */
async function stopCluster(install: Install): Promise<boolean> {
  const result = await stopTheCluster(install.dataDir, 60_000);
  return result.state === 'stopped' || result.state === 'absent';
}

// Ports drawn by the test kit (`pickFreePort`, `test-ports.ts`): out of the
// system's ephemeral ranges, where the ports the system picks itself (an
// outgoing connection's) come from; never one another live test process has
// reserved, nor one this file has already been given; never one of the local
// install's.
//
// Released before use, so a program that binds a port of the test range
// itself can still take one in between (review of #1251, pass 2). It is answered on its own signal,
// and on nothing else — no general retry that would hide a real failure:
//   - `up` refuses a port by name ("Port conflict with a process that is not
//     ours", naming the port) AND that port is still held once what the test
//     launched is stopped (`heldByStranger`): `runUps` moves the install to
//     another port and runs again. A refused port found free fails the test:
//     a listener that left before the harness looked is not told apart from a
//     wrong refusal, and the draw is what makes it not happen (pass 5);
//   - a cluster this file starts itself fails to start and its port is held by
//     a stranger (`heldByStranger` again): `startOnFreePort` starts it on
//     another one.
// Both at most three attempts, each move said on the test's output. What is
// left is `up`'s own window between its probe and Postgres binding: the
// product's, not the test's.
function freePort(): Promise<number> {
  return pickFreePort(installedPorts());
}

/** config.json's ports, or null while there is no readable one. */
function configPorts(home: string): Ports | null {
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'config.json'), 'utf-8')) as {
      ports?: Partial<Ports>;
    };
    const p = parsed.ports;
    if (
      typeof p?.web !== 'number' ||
      typeof p.runner !== 'number' ||
      typeof p.postgres !== 'number'
    )
      return null;
    return { web: p.web, runner: p.runner, postgres: p.postgres };
  } catch {
    return null;
  }
}

async function newInstall(name: string): Promise<Install> {
  const home = join(root, name);
  mkdirSync(join(home, 'user'), { recursive: true });
  const picked = { postgres: await freePort(), runner: await freePort(), web: await freePort() };
  const install: Install = {
    home,
    dataDir: join(home, 'pg-data'),
    picked,
    get ports() {
      return configPorts(home) ?? picked;
    },
  };
  installs.push(install);
  return install;
}

/**
 * Is `port` held, NOW, by a process this test did not launch? Asked only once
 * what the test launched is stopped (the launchers exited, the cluster it
 * started stopped): then no postmaster of ours runs in `dataDir`, and a port
 * that still cannot be bound belongs to another process. Never read from what
 * a process SAID about the port: a refusal of a port that is free once our own
 * processes are gone is a defect of the product, not a collision.
 */
async function heldByStranger(
  dataDir: string,
  service: keyof Ports,
  port: number,
): Promise<boolean> {
  return livePostmasterPid(dataDir) === null && !(await isPortBindable(service, port));
}

/**
 * Start a cluster this file runs itself on `port`. When the start fails
 * because another process holds that port — and only then, `heldByStranger` —
 * start it again on another one, at most three attempts in all, each move said.
 */
async function startOnFreePort<T>(
  label: string,
  dataDir: string,
  port: number,
  start: (port: number) => Promise<T>,
): Promise<{ value: T; port: number }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { value: await start(port), port };
    } catch (err) {
      if (!(await heldByStranger(dataDir, 'postgres', port)) || attempt >= 3) throw err;
      const next = await freePort();
      console.warn(
        `[tests] ${label}: port ${port} was taken by another process when the cluster ` +
          `started; starting it on ${next} (attempt ${attempt + 1} of 3)`,
      );
      port = next;
    }
  }
}

function writeInstallConfig(install: Install, postgresPassword?: string): void {
  writeFileSync(
    join(install.home, 'config.json'),
    JSON.stringify({
      ports: install.picked,
      workerSecret: randomBytes(32).toString('hex'),
      serverActionsKey: randomBytes(32).toString('base64'),
      authSecret: randomBytes(32).toString('base64'),
      bind: 'loopback',
      ...(postgresPassword === undefined ? {} : { postgresPassword }),
    }),
  );
}

function configPassword(install: Install): string | undefined {
  const file = join(install.home, 'config.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { postgresPassword?: unknown };
    return typeof parsed.postgresPassword === 'string' ? parsed.postgresPassword : undefined;
  } catch {
    return undefined;
  }
}

/** A login as the install's role: `in`, or the SQLSTATE (or error) that refused it. */
async function login(port: number, password: string, statement = 'SELECT 1'): Promise<string> {
  const url = `postgresql://nodalai:${encodeURIComponent(password)}@localhost:${port}/postgres`;
  const { db, close } = createClient(url, { max: 1 });
  try {
    await db.execute(statement);
    return 'in';
  } catch (err) {
    // Drizzle wraps the driver's error ("Failed query: …"); the SQLSTATE is on
    // the driver's error, its `cause`.
    const e = err as { code?: unknown; cause?: { code?: unknown } };
    const code = e.code ?? e.cause?.code;
    return typeof code === 'string' ? code : String(err);
  } finally {
    await close().catch(() => undefined);
  }
}

/**
 * A cluster as an install made before the fix left it: initialised with the
 * shipped password, then stopped. `prepare` runs SQL on it first, as that role.
 */
async function makeShippedCluster(install: Install, prepare?: string): Promise<void> {
  const entry = registerTestCluster({
    dataDir: install.dataDir,
    port: install.picked.postgres,
    pgCtl,
  });
  try {
    await withPostgresClusterStart('cli/postgres-password:shipped', async () => {
      const { value: handle, port } = await startOnFreePort(
        'shipped cluster',
        install.dataDir,
        install.picked.postgres,
        (p) =>
          startEmbeddedPostgres(
            install.dataDir,
            p,
            LEGACY_PG_PASSWORD,
            join(install.home, 'logs', 'postgres'),
          ),
      );
      // The install will use the port its cluster could actually take.
      install.picked.postgres = port;
      try {
        if (prepare) expect(await login(port, LEGACY_PG_PASSWORD, prepare)).toBe('in');
      } finally {
        await stopTestCluster(handle);
      }
    });
  } finally {
    unregisterTestCluster(entry);
  }
  expect(livePostmasterPid(install.dataDir)).toBeNull();
}

interface UpRun {
  /** The launcher's pid: the `nodal-agents up` process itself. */
  pid: number;
  exitCode: number | null;
  output: string;
  /** True when `until` held before the launchers exited. */
  reached: boolean;
  /**
   * True when THIS launcher said its database is ready (`Postgres ready on
   * port`): its start, password check included, is over. The cut waits for
   * it once `until` holds (`runUpsOnce`).
   */
  ready: boolean;
  /**
   * True when a launcher went as far as starting the runner or the web: its
   * own report, `Starting runner…` / `Starting web…`, printed as it spawns
   * them. Read from the run, not from a port another process may hold.
   */
  servicesStarted: boolean;
}

/** The environment of a CLI run on this install: its folder, its own user profile. */
function installEnv(install: Install): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = install.home;
  env['USERPROFILE'] = join(install.home, 'user');
  env['HOME'] = join(install.home, 'user');
  return env;
}

interface Launched {
  child: ChildProcess;
  output: () => string;
  exitCode: () => number | null | undefined;
  exited: Promise<void>;
}

function launch(install: Install): Launched {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'up'], {
    cwd: cliDir,
    env: installEnv(install),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout?.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr?.on('data', (b: Buffer) => (output += b.toString()));
  let exitCode: number | null | undefined;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    }),
  );
  const launched = { child, output: () => output, exitCode: () => exitCode, exited };
  launchedThisCase.push({ home: install.home, pid: child.pid ?? 0, launched });
  return launched;
}

/**
 * Run `nodal-agents up` on this install, `count` launchers started at the same
 * moment. `watch` is called every 25 ms while they run. When `until` holds —
 * or two seconds after a launcher said "Postgres ready", whichever comes first
 * — and every launcher has said its database is ready or has ended
 * (`cutDue`), the cluster is stopped by its own lockfile (`pg_ctl stop`), so a launcher
 * fails at its next database step, the migrations, and never reaches the
 * runner or the web. A launcher still alive a minute later is killed through
 * the handle this test holds, never by its number (#841).
 *
 * The teardown runs whatever happens in between (an assertion inside `watch`
 * included): a postmaster is never left running over a folder `afterAll` is
 * about to remove.
 */
async function runUps(
  install: Install,
  count: number,
  opts: {
    watch?: () => Promise<void>;
    until?: (outputs: readonly string[]) => Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<UpRun[]> {
  for (let attempt = 1; ; attempt++) {
    const runs = await runUpsOnce(install, count, opts);
    const taken = await takenPort(install, runs);
    if (taken === null || attempt >= 3) return runs;
    await moveOffTakenPort(install, taken, `\`up\` (attempt ${attempt + 1} of 3)`);
  }
}

/**
 * The port `up` refused because another process holds it, when that is why a
 * run stopped: `up`'s named refusal names one of this install's ports, AND
 * that port is held by a stranger now that the runs are torn down
 * (`heldByStranger`). Null when no run was refused. A refusal of a port that
 * is free once this test's own processes are stopped is not retried: it
 * fails here, with the run's output.
 */
async function takenPort(install: Install, runs: readonly UpRun[]): Promise<keyof Ports | null> {
  if (runs.some((r) => r.reached)) return null;
  for (const run of runs) {
    if (!run.output.includes('Port conflict with a process that is not ours')) continue;
    // The refusal's own lines, named with the pid where the system gives one
    // and saying it does not elsewhere (`portConflictRefusal`).
    const refusal = run.output.slice(
      run.output.indexOf('Port conflict with a process that is not ours'),
    );
    for (const m of refusal.matchAll(
      /:(\d+) is held by (?:pid \d+|a program Nodal-Agents did not start)/g,
    )) {
      const port = Number(m[1]);
      const name = (Object.keys(install.ports) as (keyof Ports)[]).find(
        (k) => install.ports[k] === port,
      );
      if (name === undefined) continue;
      if (await heldByStranger(install.dataDir, name, port)) return name;
      throw new Error(
        `\`up\` refused port ${port} (${name}) as held by another process, but nothing ` +
          "holds it once this test's own processes are stopped: not retried.\n" +
          run.output,
      );
    }
  }
  return null;
}

/** Give this install another port where another process holds one, and say so. */
async function moveOffTakenPort(install: Install, name: keyof Ports, what: string): Promise<void> {
  const from = install.ports[name];
  const to = await freePort();
  console.warn(
    `[tests] ${what}: port ${from} (${name}) was taken by another process; ` +
      `this install moves to ${to}`,
  );
  install.picked[name] = to;
  const file = join(install.home, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf-8')) as { ports: Ports };
  writeFileSync(file, JSON.stringify({ ...config, ports: { ...config.ports, [name]: to } }));
}

async function runUpsOnce(
  install: Install,
  count: number,
  opts: {
    watch?: () => Promise<void>;
    until?: (outputs: readonly string[]) => Promise<boolean>;
    timeoutMs?: number;
  },
): Promise<UpRun[]> {
  const entry = registerTestCluster({
    dataDir: install.dataDir,
    port: install.ports.postgres,
    pgCtl,
  });
  try {
    return await withPostgresClusterStart('cli/postgres-password:up', async () => {
      const launched = Array.from({ length: count }, () => launch(install));
      let reached = false;
      try {
        let readyAt: number | null = null;
        const deadline = Date.now() + (opts.timeoutMs ?? 150_000);
        while (launched.some((l) => l.exitCode() === undefined) && Date.now() < deadline) {
          await opts.watch?.();
          // The cut comes once the race is decided and no `up` is in the
          // middle of its start: every launcher said its database is ready
          // (its own password check is over) or has ended (`cutDue`). The
          // case's condition is the TEST's login; holding it does not mean
          // `up` has finished its own: a cluster stopped during `up`'s
          // authentication ends that session without a word, and `up`
          // reports a failed start the case did not cause.
          if (!reached && opts.until && (await opts.until(launched.map((l) => l.output()))))
            reached = true;
          const seen = launched.map((l) => ({
            ready: l.output().includes('Postgres ready on port'),
            ended: l.exitCode() !== undefined,
          }));
          if (readyAt === null && seen.some((l) => l.ready)) readyAt = Date.now();
          if (cutDue({ reached, readySince: readyAt, now: Date.now(), launchers: seen })) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      } finally {
        await teardown(install, launched);
      }
      const servicesStarted = launched.some((l) => /Starting (runner|web)/.test(l.output()));
      return launched.map((l) => ({
        pid: l.child.pid ?? 0,
        exitCode: l.exitCode() ?? null,
        output: l.output(),
        reached,
        ready: l.output().includes('Postgres ready on port'),
        servicesStarted,
      }));
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

/**
 * A start that had to succeed did: `up` said its database is ready and never
 * that it failed to start it. `reached` alone is the TEST's condition (its
 * own login), which holds as soon as the role has moved, even when `up`
 * fails after that.
 */
function expectStarted(run: UpRun): void {
  expect(
    { ready: run.ready, failed: run.output.includes('Failed to start Postgres') },
    run.output,
  ).toEqual({ ready: true, failed: false });
}

async function runUp(
  install: Install,
  opts: {
    watch?: () => Promise<void>;
    until?: (outputs: readonly string[]) => Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<UpRun> {
  const [run] = await runUps(install, 1, opts);
  return run!;
}

/**
 * The cluster first, gracefully, then the launchers; then the cluster again,
 * since a launcher can start one after the first stop. Each step runs even if
 * the one before it threw.
 */
async function teardown(install: Install, launched: readonly Launched[]): Promise<void> {
  try {
    await stopCluster(install);
  } finally {
    try {
      for (const l of launched) {
        const settled = await Promise.race([
          l.exited.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 60_000)),
        ]);
        if (!settled) {
          // Through the handle we hold (#841). Its cluster, if it started one,
          // is stopped by the `finally` below.
          l.child.kill('SIGKILL');
          await l.exited;
        }
      }
    } finally {
      expect(await stopCluster(install), `no postmaster left in ${install.dataDir}`).toBe(true);
    }
  }
}

/**
 * Can this machine start a cluster at all? Asked by doing it, the same judgement
 * `postgres-auth-stop.pg.test.ts` makes: GitHub's Windows runner cannot, and a
 * test that asserts a capability the OS declines to provide reports nothing
 * about the product. The skip says so, with the reason the start gave. The
 * decision itself is proven without a cluster by ensure-role-password.test.ts.
 */
const setup = await (async (): Promise<{ ok: boolean; reason: string }> => {
  try {
    await makeShippedCluster(await newInstall('probe'));
    return { ok: true, reason: '' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
})();

if (!setup.ok) {
  console.warn(
    `\n[tests] SKIPPING the embedded database password cases: ${setup.reason}\n` +
      '        The decision itself is still proven, unconditionally, by\n' +
      '        ensure-role-password.test.ts.\n',
  );
}

describe.skipIf(!setup.ok)(
  'the embedded database password @cap:installer-et-demarrer/moteur',
  () => {
    for (const preset of [undefined, 'cut-after-write-before-initdb-0123456789']) {
      const state = preset === undefined ? '1. fresh install' : '2. password written, no cluster';
      it(`${state}: the cluster is born with the password config.json holds, and never accepts the shipped one`, async () => {
        const install = await newInstall(preset === undefined ? 'fresh' : 'written-no-cluster');
        writeInstallConfig(install, preset);

        // What config.json held at the moment the cluster came into existence:
        // absent from `seen` until PG_VERSION is observed, then the password, or
        // null when there was none.
        const seen: { atBirth?: string | null } = {};
        const shippedAnswers: string[] = [];
        const run = await runUp(install, {
          watch: async () => {
            if (!('atBirth' in seen) && existsSync(join(install.dataDir, 'PG_VERSION'))) {
              seen.atBirth = configPassword(install) ?? null;
            }
            if (livePostmasterPid(install.dataDir) !== null) {
              shippedAnswers.push(await login(install.ports.postgres, LEGACY_PG_PASSWORD));
            }
          },
          until: async () => {
            const pw = configPassword(install);
            return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
          },
        });

        expect(run.reached, run.output).toBe(true);
        expectStarted(run);
        expect(run.servicesStarted, run.output).toBe(false);
        // The password existed, on disk, before initdb wrote the first file.
        expect('atBirth' in seen, 'the cluster was seen coming into existence').toBe(true);
        expect(seen.atBirth, 'config.json held a password when initdb started').toEqual(
          expect.stringMatching(/^.{16,}$/),
        );
        if (preset !== undefined) expect(seen.atBirth).toBe(preset);
        // And it is the password the role has now.
        expect(configPassword(install)).toBe(seen.atBirth);
        // The shipped password never opened this cluster, from its first second.
        expect(shippedAnswers.length).toBeGreaterThan(0);
        expect(shippedAnswers).not.toContain('in');
      }, 240_000);
    }

    it('3. an install created before the fix: `up` replaces the shipped password and goes on', async () => {
      const install = await newInstall('shipped');
      await makeShippedCluster(install);
      writeInstallConfig(install);

      // Cut once `up` has said it is done with the password (its last line on
      // it), not as soon as this test can log in: `up` checks the new password
      // with a login of its own after ALTER ROLE, and a cut during that check
      // is a cut start, which `up` reports as such.
      const run = await runUp(install, {
        until: async ([output]) => {
          const pw = configPassword(install);
          return (
            output!.includes("Replaced the database's original password") &&
            pw !== undefined &&
            (await login(install.ports.postgres, pw)) === 'in'
          );
        },
      });

      expect(run.reached, run.output).toBe(true);
      expectStarted(run);
      expect(run.servicesStarted, run.output).toBe(false);
      expect(run.output).toContain("Replaced the database's original password");
      // Re-read after the run: the password config.json names opens the role,
      // and the shipped one no longer does.
      await withClusterAgain(install, async (port) => {
        expect(await login(port, configPassword(install)!)).toBe('in');
        expect(await login(port, LEGACY_PG_PASSWORD)).toBe('28P01');
      });
    }, 300_000);

    it('a config.json from an older version, without serverActionsKey and authSecret: `up` adds both, under its lock, and nothing else changes', async () => {
      const install = await newInstall('older-config');
      const older = {
        ports: install.picked,
        workerSecret: randomBytes(32).toString('hex'),
        bind: 'loopback',
      };
      writeFileSync(join(install.home, 'config.json'), JSON.stringify(older));
      // Who holds the start lock when the secrets first appear in the file.
      let holderWhenWritten: number | null | undefined;
      const fields = () =>
        JSON.parse(readFileSync(join(install.home, 'config.json'), 'utf-8')) as Record<
          string,
          unknown
        >;

      const run = await runUp(install, {
        watch: async () => {
          if (holderWhenWritten !== undefined) return;
          let seen: Record<string, unknown>;
          try {
            seen = fields();
          } catch {
            return; // read while `up` writes it: looked at again 25 ms later
          }
          if (seen['authSecret'] !== undefined) holderWhenWritten = lockHolderPid(install);
        },
        until: async ([output]) => output!.includes('Postgres ready on port'),
      });

      expect(run.reached, run.output).toBe(true);
      expectStarted(run);
      const after = fields();
      for (const key of ['serverActionsKey', 'authSecret']) {
        expect(after[key], key).toEqual(expect.stringMatching(/^[A-Za-z0-9+/]{43}=$/));
      }
      expect(after['authSecret']).not.toBe(after['workerSecret']);
      // Written by this `up`, while it held the start lock.
      expect(holderWhenWritten, run.output).toBe(run.pid);
      // Nothing else it read was changed (the database password is `up`'s own
      // addition, before the cluster exists).
      expect(after).toMatchObject(older);
      expect(Object.keys(after).sort()).toEqual(
        [...Object.keys(older), 'serverActionsKey', 'authSecret', 'postgresPassword'].sort(),
      );
    }, 300_000);

    it('4. cut after the write, before ALTER ROLE: the next start moves the role to the written password', async () => {
      const install = await newInstall('written-not-applied');
      await makeShippedCluster(install);
      const written = 'cut-after-write-before-alter-0123456789';
      writeInstallConfig(install, written);

      const run = await runUp(install, {
        until: async () => (await login(install.ports.postgres, written)) === 'in',
      });

      expect(run.reached, run.output).toBe(true);
      expectStarted(run);
      expect(run.servicesStarted, run.output).toBe(false);
      expect(configPassword(install)).toBe(written);
      await withClusterAgain(install, async (port) => {
        expect(await login(port, written)).toBe('in');
        expect(await login(port, LEGACY_PG_PASSWORD)).toBe('28P01');
      });
    }, 300_000);

    it('5. cut after ALTER ROLE: the next start opens the database as it is', async () => {
      const install = await newInstall('applied');
      const written = 'cut-after-alter-role-0123456789';
      // A role already on the written password: what ALTER ROLE leaves behind.
      await makeShippedCluster(install, `ALTER ROLE nodalai WITH PASSWORD '${written}'`);
      writeInstallConfig(install, written);

      const run = await runUp(install, {
        until: async () => (await login(install.ports.postgres, written)) === 'in',
      });

      expect(run.reached, run.output).toBe(true);
      expectStarted(run);
      expect(run.servicesStarted, run.output).toBe(false);
      expect(configPassword(install)).toBe(written);
    }, 300_000);

    it('the harness itself: an error thrown while `up` runs still stops its cluster and its launcher', async () => {
      const install = await newInstall('harness-throws');
      writeInstallConfig(install);

      const thrown = await runUp(install, {
        watch: async () => {
          if (livePostmasterPid(install.dataDir) !== null) throw new Error('THROWN_WHILE_UP_RUNS');
        },
      }).then(
        () => null,
        (err: unknown) => err,
      );

      expect(String(thrown)).toContain('THROWN_WHILE_UP_RUNS');
      // Nothing left behind for `afterAll` to delete a folder under.
      expect(livePostmasterPid(install.dataDir)).toBeNull();
      expect(lockHolderPid(install)).toBeNull();
    }, 300_000);

    it('the harness itself: a port another process holds before `up` is left for another one, and said', async () => {
      const install = await newInstall('port-taken-before-up');
      writeInstallConfig(install);
      const taken = install.picked.postgres;
      const holder = await holdPort(taken);
      try {
        const run = await runUp(install, {
          timeoutMs: 90_000,
          until: async () => {
            const pw = configPassword(install);
            return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
          },
        });
        expect(run.reached, run.output).toBe(true);
        expectStarted(run);
        expect(run.output).not.toContain('Port conflict');
        expect(install.ports.postgres).not.toBe(taken);
      } finally {
        await holder.close();
      }
    }, 300_000);

    it('the harness itself: a cluster it starts on a port another process holds starts on another one', async () => {
      const install = await newInstall('port-taken-shipped');
      const taken = install.picked.postgres;
      const holder = await holdPort(taken);
      try {
        await makeShippedCluster(install, 'SELECT 1');
        expect(install.picked.postgres).not.toBe(taken);
      } finally {
        await holder.close();
      }
    }, 300_000);

    it('the shipped password cannot be replaced: `up` stops with the named error, and starts nothing', async () => {
      const install = await newInstall('cannot-replace');
      // A real refusal from the server: every transaction of this role is
      // read-only, so ALTER ROLE fails with SQLSTATE 25006.
      await makeShippedCluster(
        install,
        'ALTER ROLE nodalai SET default_transaction_read_only = on',
      );
      writeInstallConfig(install);

      const run = await runUp(install);

      expect(run.exitCode, run.output).not.toBe(0);
      expect(run.exitCode, run.output).not.toBeNull();
      expect(run.output).toContain('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
      expect(run.output).toContain('read-only transaction');
      // It stopped THERE: no migration was attempted, nothing went on with the
      // shipped password.
      expect(run.output).not.toContain('Applying database migrations');
      expect(run.output).not.toContain('Migration');
      // Nothing is left running: the cluster it started is stopped, and it
      // never went as far as starting the runner or the web.
      expect(livePostmasterPid(install.dataDir)).toBeNull();
      expect(run.output).not.toMatch(/Starting (runner|web)/);
    }, 300_000);

    for (const kind of ['fresh', 'shipped'] as const) {
      const label =
        kind === 'fresh' ? 'on a fresh install' : 'on an install created before the fix';
      it(`two \`up\` at the same moment ${label}: one starts, the other stops on the lock, and the next start opens the database`, async () => {
        const install = await newInstall(`race-${kind}`);
        if (kind === 'shipped') await makeShippedCluster(install);
        writeInstallConfig(install);

        const runs = await runUps(install, 2, {
          until: async () => {
            const pw = configPassword(install);
            return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
          },
        });
        const all = runs.map((r) => r.output).join('\n----\n');

        // What the lock is for, first: config.json and the role agree.
        expect(runs[0]!.reached, all).toBe(true);
        const password = configPassword(install)!;
        const next = await runUp(install, {
          until: async () => (await login(install.ports.postgres, password)) === 'in',
        });
        expect(next.reached, next.output).toBe(true);
        expectStarted(next);
        expect(next.output).not.toContain('EMBEDDED_POSTGRES_PASSWORD');
        expect(configPassword(install)).toBe(password);
        await withClusterAgain(install, async (port) => {
          expect(await login(port, LEGACY_PG_PASSWORD)).toBe('28P01');
        });

        // And how: one launcher went on to the database and started it (the
        // cut waits for its ready line), the other stopped at once on the
        // lock, naming the first, before it touched the database.
        const losers = runs.filter((r) => r.output.includes('START_LOCK_HELD'));
        const winners = runs.filter((r) => !r.output.includes('START_LOCK_HELD'));
        expect(losers, all).toHaveLength(1);
        expect(winners, all).toHaveLength(1);
        expectStarted(winners[0]!);
        expect(losers[0]!.exitCode).toBe(1);
        expect(losers[0]!.output).toContain(`pid ${winners[0]!.pid}`);
        expect(losers[0]!.output).not.toContain('Starting embedded Postgres');
        expect(
          runs.every((r) => !r.servicesStarted),
          all,
        ).toBe(true);
      }, 400_000);
    }

    it('a start lock held by a live process: `up` stops at once and writes nothing in the folder', async () => {
      const install = await newInstall('lock-held');
      writeInstallConfig(install);
      const before = readFileSync(join(install.home, 'config.json'), 'utf-8');
      const listing = readdirSync(install.home).sort();
      const registry = nodalInstancesDir(join(install.home, 'user'));
      const holder = holdStartLock(install);
      try {
        const holderPid = await holder.held;
        const run = await runUp(install);

        expect(run.exitCode, run.output).toBe(1);
        expect(run.output).toContain('START_LOCK_HELD');
        expect(run.output).toContain(`pid ${holderPid}`);
        expect(run.output).toContain(`This command wrote nothing in ${install.home}.`);
        expect(readFileSync(join(install.home, 'config.json'), 'utf-8')).toBe(before);
        // Nothing else either: no instance registered, no pids/, logs/ or
        // pg-data/ created — the folder holds what it held, plus the lock.
        expect(existsSync(registry)).toBe(false);
        expect(readdirSync(install.home).sort()).toEqual([...listing, 'start.lock'].sort());
        expect(livePostmasterPid(install.dataDir)).toBeNull();
        expect(lockHolderPid(install)).toBe(holderPid);
      } finally {
        await holder.kill();
      }
    }, 120_000);

    it('a start lock left by a process that died: the next `up` takes it over and starts', async () => {
      const install = await newInstall('lock-dead');
      writeInstallConfig(install);
      const holder = holdStartLock(install);
      const holderPid = await holder.held;
      await holder.kill();
      // Killed outright: the file still names it.
      expect(lockHolderPid(install)).toBe(holderPid);

      const run = await runUp(install, {
        until: async () => {
          const pw = configPassword(install);
          return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
        },
      });

      expect(run.reached, run.output).toBe(true);
      expectStarted(run);
      expect(run.output).toContain(
        `Took over the start lock left by \`nodal-agents fixture\` (pid ${holderPid}`,
      );
      // And the start released it on its way out.
      expect(lockHolderPid(install)).toBeNull();
    }, 300_000);

    // `down` does not take the start lock: it is how a start that hangs is
    // stopped. It stops the services of the install, Postgres included, never
    // the `up` that holds the lock; that `up` fails at its next step on the
    // database and leaves through its own error path, which releases the lock.
    // What this proves, and only this: a `down` that crosses the start while
    // Postgres is up and before the migrations. A `down` that lands after the
    // start's last health check is not proven here: that `up` then says it is
    // ready with everything stopped (as before this PR).
    it('`down` while the start is at its database step (Postgres up, migrations not run): the start stops by itself, and releases its lock', async () => {
      const install = await newInstall('down-during-up');
      writeInstallConfig(install);
      let down: { code: number | null; output: string; lockedBy: number | null } | null = null;
      const run = await runUp(install, {
        until: async () => {
          if (livePostmasterPid(install.dataDir) === null) return false;
          const lockedBy = lockHolderPid(install);
          if (lockedBy === null) return false;
          const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'down'], {
            cwd: cliDir,
            env: installEnv(install),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let output = '';
          child.stdout.on('data', (b: Buffer) => (output += b.toString()));
          child.stderr.on('data', (b: Buffer) => (output += b.toString()));
          const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
          down = { code, output, lockedBy };
          return true;
        },
      });

      const d = down as { code: number | null; output: string; lockedBy: number | null } | null;
      expect(d, run.output).not.toBeNull();
      // `down` ran while THIS start held the lock, and stopped what it found.
      expect(d!.lockedBy).toBe(run.pid);
      expect(d!.code, d!.output).toBe(0);
      // The start was not killed (the teardown kills only after a minute and
      // then reads null): it ended by itself, with an error.
      expect(run.exitCode, run.output).toBe(1);
      // And it released its lock on the way out: nothing to take over.
      expect(lockHolderPid(install)).toBeNull();
      expect(livePostmasterPid(install.dataDir)).toBeNull();
    }, 300_000);

    it('`init --force` on an install that has its database keeps the password: the next start opens it', async () => {
      const install = await newInstall('init-force');
      writeInstallConfig(install);
      const first = await runUp(install, {
        until: async () => {
          const pw = configPassword(install);
          return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
        },
      });
      expect(first.reached, first.output).toBe(true);
      expectStarted(first);
      const password = configPassword(install)!;
      const portsBefore = install.ports;

      const init = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/index.ts', 'init', '--force', '--non-interactive'],
        { cwd: cliDir, env: installEnv(install), encoding: 'utf-8', windowsHide: true },
      );
      expect(init.status, `${init.stdout}${init.stderr}`).toBe(0);
      expect(configPassword(install)).toBe(password);

      // `init` wrote its default settings (ports 3000/3001/25432, LAN): this
      // install's own ports go back, as its owner would set them. The password
      // is not touched.
      const file = join(install.home, 'config.json');
      const written = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
      delete written['auth'];
      writeFileSync(file, JSON.stringify({ ...written, ports: portsBefore, bind: 'loopback' }));

      const next = await runUp(install, {
        until: async () => (await login(install.ports.postgres, password)) === 'in',
      });
      expect(next.reached, next.output).toBe(true);
      expectStarted(next);
      expect(next.output).not.toContain('EMBEDDED_POSTGRES_PASSWORD');
      expect(configPassword(install)).toBe(password);
    }, 400_000);
  },
);

/**
 * A process that takes this install's start lock with the real OS probes and
 * keeps it. `held` gives its pid once taken; `kill` ends it outright, so that
 * nothing releases the file.
 */
function holdStartLock(install: Install): { held: Promise<number>; kill: () => Promise<void> } {
  const child = spawn(process.execPath, ['--import', 'tsx', lockFixture, install.home, 'hold'], {
    cwd: cliDir,
    env: installEnv(install),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stderr.on('data', (b: Buffer) => (output += b.toString()));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const held = new Promise<number>((resolve, reject) => {
    child.stdout.on('data', (b: Buffer) => {
      output += b.toString();
      const m = /HELD (\d+)/.exec(output);
      if (m) resolve(Number(m[1]));
    });
    void exited.then(() => reject(new Error(`the lock holder ended first: ${output}`)));
  });
  return {
    held,
    kill: async () => {
      // Outright, through the handle we hold (#841): no exit hook runs.
      child.kill('SIGKILL');
      await exited;
    },
  };
}

/**
 * Another process holding `port`, as far as anyone else can tell: listening
 * on it, on IPv4 and IPv6 loopback where available, closing every connection
 * at once.
 */
async function holdPort(port: number): Promise<{ close: () => Promise<void> }> {
  const servers: Server[] = [];
  for (const host of ['127.0.0.1', '::1']) {
    const server = createServer((socket) => socket.destroy());
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, host, () => resolve(true));
    });
    if (listening) servers.push(server);
  }
  expect(servers.length, `port ${port} could be held`).toBeGreaterThan(0);
  return {
    close: async () => {
      await Promise.all(servers.map((sv) => new Promise<void>((r) => sv.close(() => r()))));
    },
  };
}

/**
 * Start the install's cluster again, in this process, with the password
 * config.json holds, to read the role from the outside; then stop it.
 */
async function withClusterAgain(
  install: Install,
  read: (port: number) => Promise<void>,
): Promise<void> {
  const entry = registerTestCluster({
    dataDir: install.dataDir,
    port: install.ports.postgres,
    pgCtl,
  });
  try {
    const { value: handle, port } = await withPostgresClusterStart(
      'cli/postgres-password:reread',
      () =>
        startOnFreePort('re-read cluster', install.dataDir, install.ports.postgres, (p) =>
          startEmbeddedPostgres(
            install.dataDir,
            p,
            configPassword(install)!,
            join(install.home, 'logs', 'postgres'),
          ),
        ),
    );
    try {
      await read(port);
    } finally {
      await stopTestCluster(handle);
    }
  } finally {
    unregisterTestCluster(entry);
  }
  expect(livePostmasterPid(install.dataDir)).toBeNull();
}
