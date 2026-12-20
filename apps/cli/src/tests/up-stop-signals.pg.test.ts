// up-stop-signals.pg.test.ts — a foreground `up` asked to stop by a signal
// stops what it started: the runner, the web and the database (#1263, #1297).
//
// SIGINT is what a terminal sends on Ctrl+C, SIGTERM what a service manager
// sends (systemd, launchd), SIGHUP a terminal that hangs up. `up` listens to
// each (`stop-signals.ts`) from BEFORE the database's start: its `shutdown`
// stops the runner, the web, then the database through the one stop
// (`stopCluster`), and exits 0: a supervisor restarts `up` on a non-zero exit
// (`autostart.ts`, the comment above `process.exit(0)` in `up`'s `shutdown`).
// A signal that comes DURING the database's start ends the start, which stops
// what it launched; `up` says what the database was left as, and exits 0.
// A DETACHED `up` stopped the same way, before it hands the terminal back,
// exits 1 and says the start was stopped: `up` exits 0 when it did what it was
// asked (`shutdownReport`). That pair runs `up`'s database stage
// (fixtures/database-stage.fixture.ts) and signals it once it holds.
//
// Since #1263 the database is started by `pg_ctl`, not as a child of `up`:
// nothing stops it if `up` leaves without its `shutdown`. That is what this
// file proves does not happen. The signal goes to `up` alone, through the
// handle this test holds, never to a number (#841): what stops the runner,
// the web and the database is `up`, nothing else. What "nothing is left" means
// is read from the system, not from the lockfile alone: no `postgres` process
// works in the data directory, or in a creation folder next to it.
//
// A signal during a start lands where it lands: the case waits for a mark of
// the step it aims at (the creation folder for initdb, `PG_VERSION` for the
// server's start) and sends it at once; what it proves holds wherever it
// landed. A job runs the file ten times to cover the race (M6 of #1297).
//
// REAL: the CLI from source and the BUILT web (`next start`). Each case is
// independent of the others: an install of its own (a launcher log shared by
// two cases says `started` before the second one has started anything), ports
// of its own drawn free (a database a red case left would hold the default
// port of the next one), and its own clean-up in a `finally`. It needs the web
// build, so it runs only where a job builds it first and says so with
// `NODAL_FOREGROUND_UP=1`; anywhere else it is skipped, the reason in the
// title. Not on Windows: there a signal sent to a process is TerminateProcess
// (libuv), not a signal, and the closing of a console is not reproduced here.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { pickFreePort } from '@nodal-agents/test-kit';
import { processState } from '@nodal-agents/shared/process-state';
import { livePostmasterPid, stopCluster } from '../lib/postgres.ts';
import { DETACHED_START_STOPPED_LINE } from '../lib/stop-signals.ts';
import { stopTestCluster } from './cluster-probe.ts';

// Every stop of a cluster here goes through stopRealCluster (#1330), by
// stopTestCluster: asked again while the system does not answer, within
// Q = STOP_QUESTIONS_BUDGET_MS (30 s, pinned in cluster-probe.test.ts). Each
// timeout is what it had, plus Q per stop, written as a number.
import { HELD_LINE } from './database-stage-gate.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const stageFixture = fileURLToPath(
  new URL('./fixtures/database-stage.fixture.ts', import.meta.url),
);
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const WEB_BUILD = join(repoRoot, 'apps', 'web', '.next', 'BUILD_ID');

const ENABLED = process.env['NODAL_FOREGROUND_UP'] === '1';
const SKIPPED_WHY =
  'skipped: needs the built web, run by a job that builds it and sets NODAL_FOREGROUND_UP=1';

interface Install {
  home: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  launcherLog: string;
}

/** Every port this file has drawn: never drawn twice. */
const drawn: number[] = [];
async function drawPort(): Promise<number> {
  const port = await pickFreePort(drawn);
  drawn.push(port);
  return port;
}

async function freshInstall(): Promise<Install> {
  const home = mkdtempSync(join(tmpdir(), 'nodal-up-signals-'));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = home;
  env['NODALAI_NO_BROWSER'] = '1';
  // A profile of its own: `up` declares its home in the per-user registry of
  // installs, which is not this test's to write.
  mkdirSync(join(home, 'user'));
  env['HOME'] = join(home, 'user');
  // Its own ports, on loopback; the rest of what `up` reads is written as
  // `init` would.
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      ports: { postgres: await drawPort(), runner: await drawPort(), web: await drawPort() },
      workerSecret: randomBytes(32).toString('hex'),
      serverActionsKey: randomBytes(32).toString('base64'),
      authSecret: randomBytes(32).toString('base64'),
      bind: 'loopback',
    }),
  );
  return {
    home,
    env,
    dataDir: join(home, 'pg-data'),
    launcherLog: join(home, 'logs', 'launcher.log'),
  };
}

/** Whatever a case left, red or green: `up` killed, the real `down`, then the one stop. */
async function cleanUp(install: Install, up: ReturnType<typeof spawn> | null): Promise<void> {
  if (up !== null && up.exitCode === null && up.signalCode === null) {
    const ended = new Promise((r) => up.once('exit', r));
    up.kill('SIGKILL');
    await ended;
  }
  await execa(process.execPath, ['--import', 'tsx', 'src/index.ts', 'down'], {
    cwd: cliDir,
    env: install.env,
    extendEnv: false,
    reject: false,
    timeout: 120_000,
    windowsHide: true,
  });
  // Thrown unless the cluster is gone, BEFORE its folder is removed: a folder
  // removed under a live postmaster would hide the very defect this file
  // looks for.
  await stopTestCluster({ stop: () => stopCluster(install.dataDir, 60_000) });
  rmSync(install.home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

const lines = (file: string): string[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
    : [];

/**
 * The server's own log of this install, every file of it in order
 * (`<home>/logs/postgres/<folder>-<digest>/postgresql-<day>.log`,
 * pg-logging.ts). The lifecycle lines are LOG, kept at `warning`.
 */
function serverLog(home: string): string[] {
  const root = join(home, 'logs', 'postgres');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.log'))
    .sort()
    .flatMap((f) => lines(join(root, f)));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function within(ms: number, what: () => boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (what()) return true;
    await sleep(100);
  }
  return what();
}

const gone = (pid: number): boolean => processState(pid).state === 'gone';

/**
 * The `postgres` processes working in the data directory or in a creation
 * folder next to it, read from /proc (Linux): the postmaster and its children
 * work in the data directory, initdb's server in its creation folder. Read
 * from the system, not from `postmaster.pid`: a server that never claimed the
 * folder is in none of its files.
 */
function postgresWorkingIn(dataDir: string): number[] {
  const found: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/comm`, 'utf8').trim() !== 'postgres') continue;
      const cwd = readlinkSync(`/proc/${name}/cwd`);
      if (cwd === dataDir || cwd.startsWith(`${dataDir}.creating-`)) found.push(Number(name));
    } catch {
      /* a process that ended between the listing and the reading */
    }
  }
  return found;
}

/** The creation folders next to the data directory. */
const creationFolders = (install: Install): string[] =>
  readdirSync(install.home).filter((n) => n.startsWith('pg-data.creating-'));

interface RunningUp {
  child: ReturnType<typeof spawn>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  ended: () => boolean;
  output: () => string;
}

function launchUp(install: Install): RunningUp {
  let output = '';
  let upEnded = false;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/index.ts', 'up', '--skip-renderer-install'],
    { cwd: cliDir, env: install.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  child.stdout!.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr!.on('data', (b: Buffer) => (output += b.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, sig) => resolve({ code, signal: sig })),
  );
  void exited.then(() => (upEnded = true));
  return { child, exited, ended: () => upEnded, output: () => output };
}

/**
 * `up`'s database stage (`withStartedDatabase`, fixtures/database-stage.fixture.ts),
 * `detach` given as `up` is given it. The stage says `HELD_LINE` once it is
 * over, and then holds while its standard input stays open: this test never
 * closes it, so the stage ends only through `up`'s `shutdown`.
 */
function launchStage(install: Install, detach: boolean): RunningUp {
  let output = '';
  let ended = false;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', stageFixture, ...(detach ? ['--detach'] : [])],
    { cwd: cliDir, env: install.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  child.stdout!.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr!.on('data', (b: Buffer) => (output += b.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, sig) => resolve({ code, signal: sig })),
  );
  void exited.then(() => (ended = true));
  return { child, exited, ended: () => ended, output: () => output };
}

const startedLines = (install: Install): number =>
  lines(install.launcherLog).filter((l) => / started /.test(l)).length;

/**
 * Wait for `up` to say `started` (its `count`-th time in this install), then
 * stop it with `signal` and check that its services and its database are gone.
 */
async function startThenStop(
  install: Install,
  up: RunningUp,
  signal: NodeJS.Signals,
  count = 1,
): Promise<void> {
  const started = await within(480_000, () => up.ended() || startedLines(install) >= count);
  expect(started && !up.ended(), `up never said started:\n${up.output()}`).toBe(true);

  // What it started, read before the signal: `shutdown` clears the file.
  const pids = JSON.parse(readFileSync(join(install.home, 'pids', 'processes.json'), 'utf8')) as {
    runner?: number;
    web?: number;
  };
  const postmaster = livePostmasterPid(install.dataDir);
  expect({ runner: pids.runner, web: pids.web, postmaster }).toEqual({
    runner: expect.any(Number),
    web: expect.any(Number),
    postmaster: expect.any(Number),
  });

  expect(up.child.kill(signal)).toBe(true);
  const end = await Promise.race([up.exited, sleep(180_000).then(() => null)]);
  expect(end, `up did not end within 180 s after ${signal}:\n${up.output()}`).not.toBeNull();

  const left = {
    exit: end,
    lockfile: existsSync(join(install.dataDir, 'postmaster.pid')),
    postmaster: processState(postmaster!).state,
    // The services are stopped by `up` before the database; a few seconds for
    // the kernel to finish reaping them.
    runnerGone: await within(5_000, () => gone(pids.runner!)),
    webGone: await within(5_000, () => gone(pids.web!)),
    postgresLeft: postgresWorkingIn(install.dataDir),
  };
  expect(left, up.output()).toEqual({
    exit: { code: 0, signal: null },
    lockfile: false,
    postmaster: 'gone',
    runnerGone: true,
    webGone: true,
    postgresLeft: [],
  });
  expect(up.output()).toMatch(/Stopped\. Goodbye!\s*$/);
  const log = lines(install.launcherLog);
  expect(log.filter((l) => / shutdown cause=/.test(l)).at(-1), log.join('\n')).toMatch(
    new RegExp(` shutdown cause=${signal}$`),
  );
  // The start had returned: `up` had said `started`.
  expect(log.filter((l) => / shutdown-database /.test(l)).at(-1), log.join('\n')).toMatch(
    / shutdown-database state=stopped budgetMs=\d+ start=returned$/,
  );

  // A CLEAN stop, not only a database that is no longer there: after the last
  // time it said it was ready, the server received the stop `pg_ctl stop -m
  // fast` asks for, and finished it (a checkpoint written, nothing to recover
  // at the next start).
  const server = serverLog(install.home);
  const ready = server
    .map((l) => l.includes('database system is ready to accept connections'))
    .lastIndexOf(true);
  const after = server.slice(ready + 1);
  const requested = after.findIndex((l) => l.includes('received fast shutdown request'));
  const shutDown = after.findIndex((l) => l.includes('database system is shut down'));
  expect(
    { ready: ready >= 0, requested: requested >= 0, shutDownAfterIt: shutDown > requested },
    server.join('\n'),
  ).toEqual({ ready: true, requested: true, shutDownAfterIt: true });
}

/**
 * A signal sent as soon as `mark` holds, during the database's start: `up`
 * exits 0, says the last line of a stop that left nothing, says the state of
 * its database, and no `postgres` process of the install is left.
 */
async function signalDuringStart(
  install: Install,
  up: RunningUp,
  signal: NodeJS.Signals,
  mark: () => boolean,
): Promise<void> {
  const reached = await within(240_000, () => up.ended() || mark());
  expect(reached && !up.ended(), `the start never reached its mark:\n${up.output()}`).toBe(true);
  expect(up.child.kill(signal)).toBe(true);
  const end = await Promise.race([up.exited, sleep(180_000).then(() => null)]);
  expect(end, `up did not end within 180 s after ${signal}:\n${up.output()}`).not.toBeNull();
  const left = {
    exit: end,
    postgresLeft: (await within(10_000, () => postgresWorkingIn(install.dataDir).length === 0))
      ? []
      : postgresWorkingIn(install.dataDir),
    livePostmaster: livePostmasterPid(install.dataDir),
  };
  expect(left, up.output()).toEqual({
    exit: { code: 0, signal: null },
    postgresLeft: [],
    livePostmaster: null,
  });
  expect(up.output()).toMatch(/The database (\(pid \d+\) was stopped|was not running: )/);
  expect(up.output()).toMatch(/Stopped\. Goodbye!\s*$/);
  const log = lines(install.launcherLog);
  expect(
    log.some((l) => new RegExp(` shutdown cause=${signal}$`).test(l)),
    log.join('\n'),
  ).toBe(true);
  // The start reads the stop request before each of its steps and after its
  // last one (`prepareStartedCluster`): a signal while it runs ends it as
  // failed, never as returned.
  expect(
    log.some((l) => / shutdown-database state=(stopped|absent) budgetMs=\d+ start=failed$/.test(l)),
    log.join('\n'),
  ).toBe(true);
}

// The skipped case that says why is registered only where the file is not
// enabled: registered and skipped everywhere, it would be a case that did not
// run in the very job that enables the file, and `expect-tests-ran --no-skip`
// (ci.yml, `build` job) would make that job red.
if (!ENABLED && process.platform !== 'win32') {
  describe('a foreground up stopped by a signal (not enabled here)', () => {
    it.skip(SKIPPED_WHY, () => {});
  });
}

describe.runIf(ENABLED && process.platform !== 'win32')(
  'a foreground up stopped by a signal stops the runner, the web and the database (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    const requireBuild = (): void => {
      // Fail loud where the job promised a build and there is none.
      expect(existsSync(WEB_BUILD), `the web has no production build: ${WEB_BUILD}`).toBe(true);
    };

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      it(`${signal}: up stops its services and its database, then exits 0`, async () => {
        requireBuild();
        const install = await freshInstall();
        let up: RunningUp | null = null;
        try {
          up = launchUp(install);
          await startThenStop(install, up, signal);
        } finally {
          await cleanUp(install, up?.child ?? null);
        }
      }, 930_000); // 900 s + 1 stop x Q (cleanUp)
    }

    it('a signal while the database is being created: initdb is ended, nothing is left, and the next up creates it and starts', async () => {
      requireBuild();
      const install = await freshInstall();
      let up: RunningUp | null = null;
      try {
        up = launchUp(install);
        await signalDuringStart(install, up, 'SIGTERM', () => creationFolders(install).length > 0);
        // The next start: whatever the cut creation left is removed, the
        // database is created whole, and the stack starts and stops.
        up = launchUp(install);
        await startThenStop(install, up, 'SIGINT');
        expect(creationFolders(install)).toEqual([]);
      } finally {
        await cleanUp(install, up?.child ?? null);
      }
    }, 930_000); // 900 s + 1 stop x Q (cleanUp)

    // `up` exits 0 when it did what it was asked (`shutdownReport`). The signal
    // is sent once the database stage says it holds: where it lands is decided
    // by the test, never by which side is faster.
    for (const mode of ['detached', 'foreground'] as const) {
      it(`${mode}: a signal once the database stage is over: everything is stopped, exit ${mode === 'detached' ? '1, the start said stopped' : '0'}`, async () => {
        const install = await freshInstall();
        let stage: RunningUp | null = null;
        try {
          stage = launchStage(install, mode === 'detached');
          const held = await within(
            240_000,
            () => stage!.ended() || stage!.output().includes(HELD_LINE),
          );
          expect(held && !stage.ended(), `the stage never said it holds:\n${stage.output()}`).toBe(
            true,
          );
          const postmaster = livePostmasterPid(install.dataDir);
          expect(postmaster, stage.output()).toEqual(expect.any(Number));

          expect(stage.child.kill('SIGTERM')).toBe(true);
          const end = await Promise.race([stage.exited, sleep(180_000).then(() => null)]);
          expect(end, `the stage did not end within 180 s:\n${stage.output()}`).not.toBeNull();

          const log = lines(install.launcherLog);
          expect(
            {
              exit: end,
              postmaster: processState(postmaster!).state,
              postgresLeft: postgresWorkingIn(install.dataDir),
              saidStopped: stage.output().includes(DETACHED_START_STOPPED_LINE),
              lastLine: /Stopped\. Goodbye!\s*$/.test(
                stage.output().replace(DETACHED_START_STOPPED_LINE, ''),
              ),
              database: log
                .filter((l) => / shutdown-database /.test(l))
                .at(-1)
                ?.replace(/.* shutdown-database /, ''),
            },
            `${stage.output()}\n${log.join('\n')}`,
          ).toEqual({
            exit: { code: mode === 'detached' ? 1 : 0, signal: null },
            postmaster: 'gone',
            postgresLeft: [],
            saidStopped: mode === 'detached',
            lastLine: true,
            database: expect.stringMatching(
              mode === 'detached'
                ? /^state=stopped budgetMs=\d+ DETACHED_START_STOPPED: .* start=returned$/
                : /^state=stopped budgetMs=\d+ start=returned$/,
            ),
          });
        } finally {
          await cleanUp(install, stage?.child ?? null);
        }
      }, 930_000); // 900 s + 1 stop x Q (cleanUp)
    }

    it('a signal while the server is starting: what it launched is stopped, nothing is left', async () => {
      requireBuild();
      const install = await freshInstall();
      let up: RunningUp | null = null;
      try {
        up = launchUp(install);
        await signalDuringStart(install, up, 'SIGTERM', () =>
          existsSync(join(install.dataDir, 'PG_VERSION')),
        );
      } finally {
        await cleanUp(install, up?.child ?? null);
      }
    }, 930_000); // 900 s + 1 stop x Q (cleanUp)
  },
);
