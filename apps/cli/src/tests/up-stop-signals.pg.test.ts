// up-stop-signals.pg.test.ts — a foreground `up` asked to stop by a signal
// stops what it started: the runner, the web and the database (#1263).
//
// SIGINT is what a terminal sends on Ctrl+C, SIGTERM what a service manager
// sends (systemd, launchd). `up` listens to both (`stop-signals.ts`) and its
// `shutdown` stops the runner, the web, then the database through the one stop
// (`stopCluster`), and exits 0: a supervisor restarts `up` on a non-zero exit
// (`autostart.ts`, the comment above `process.exit(0)` in `up`'s `shutdown`).
//
// Since #1263 the database is started by `pg_ctl`, not as a child of `up`:
// nothing stops it if `up` leaves without its `shutdown`. That is what this
// file proves does not happen. The signal goes to `up` alone, through the
// handle this test holds, never to a number (#841): what stops the runner,
// the web and the database is `up`, nothing else.
//
// REAL: the CLI from source and the BUILT web (`next start`). Each case is
// independent of the other: an install of its own (a launcher log shared by
// two cases says `started` before the second one has started anything), ports
// of its own drawn free (a database a red case left would hold the default
// port of the next one), and its own clean-up in a `finally`. It needs the web build, so it runs
// only where a job builds it first and says so with `NODAL_FOREGROUND_UP=1`;
// anywhere else it is skipped, the reason in the title. Not on Windows: there
// a signal sent to a process is TerminateProcess (libuv), not a signal; the
// console-close case of `up-foreground-windows.test.ts` covers that system.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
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
  if (livePostmasterPid(install.dataDir) !== null) await stopCluster(install.dataDir, 60_000);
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
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      it(`${signal}: up stops its services and its database, then exits 0`, async () => {
        // Fail loud where the job promised a build and there is none.
        expect(existsSync(WEB_BUILD), `the web has no production build: ${WEB_BUILD}`).toBe(true);
        const install = await freshInstall();
        let up: ReturnType<typeof spawn> | null = null;
        try {
          let output = '';
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', 'src/index.ts', 'up', '--skip-renderer-install'],
            { cwd: cliDir, env: install.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
          );
          up = child;
          child.stdout.on('data', (b: Buffer) => (output += b.toString()));
          child.stderr.on('data', (b: Buffer) => (output += b.toString()));
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => child.once('exit', (code, sig) => resolve({ code, signal: sig })),
          );
          let upEnded = false;
          void exited.then(() => (upEnded = true));

          const started = await within(
            480_000,
            () => upEnded || lines(install.launcherLog).some((l) => / started /.test(l)),
          );
          expect(started && !upEnded, `up never said started:\n${output}`).toBe(true);

          // What it started, read before the signal: `shutdown` clears the file.
          const pids = JSON.parse(
            readFileSync(join(install.home, 'pids', 'processes.json'), 'utf8'),
          ) as { runner?: number; web?: number };
          const postmaster = livePostmasterPid(install.dataDir);
          expect({ runner: pids.runner, web: pids.web, postmaster }).toEqual({
            runner: expect.any(Number),
            web: expect.any(Number),
            postmaster: expect.any(Number),
          });

          expect(child.kill(signal)).toBe(true);
          const end = await Promise.race([exited, sleep(180_000).then(() => null)]);
          expect(end, `up did not end within 180 s after ${signal}:\n${output}`).not.toBeNull();

          const left = {
            exit: end,
            lockfile: existsSync(join(install.dataDir, 'postmaster.pid')),
            postmaster: processState(postmaster!).state,
            // The services are stopped by `up` before the database; a few
            // seconds for the kernel to finish reaping them.
            runnerGone: await within(5_000, () => gone(pids.runner!)),
            webGone: await within(5_000, () => gone(pids.web!)),
          };
          expect(left, output).toEqual({
            exit: { code: 0, signal: null },
            lockfile: false,
            postmaster: 'gone',
            runnerGone: true,
            webGone: true,
          });
          const log = lines(install.launcherLog);
          expect(
            log.some((l) => new RegExp(` shutdown cause=${signal}$`).test(l)),
            log.join('\n'),
          ).toBe(true);
          expect(
            log.some((l) => / shutdown-database state=stopped budgetMs=\d+$/.test(l)),
            log.join('\n'),
          ).toBe(true);

          // A CLEAN stop, not only a database that is no longer there: after
          // the last time it said it was ready, the server received the stop
          // `pg_ctl stop -m fast` asks for, and finished it (a checkpoint
          // written, nothing to recover at the next start).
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
        } finally {
          await cleanUp(install, up);
        }
      }, 900_000);
    }
  },
);
