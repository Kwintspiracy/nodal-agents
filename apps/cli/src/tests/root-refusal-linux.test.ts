// root-refusal-linux.test.ts — the database never runs as root, and nothing
// Nodal does as root signals another account's database (#1277).
//
// Postgres refuses root: initdb, pg_ctl and the server each stop on it. The
// embedded-postgres package used to work around that by creating a system
// account for the server; Nodal no longer does (#1263). So:
//   · `up` run as root is refused before it writes anything, with the cause
//     and what to do, in Nodal's words, not initdb's: the home and the
//     profile beside it (where the registry of installs lives) are listed
//     before and after (every entry, its owner and mode), and the two
//     listings are equal (the first run found an empty `pg-data` in the
//     home, created by `up` before the refusal: run 50441454713);
//   · `down` run as root on a stack an ordinary account started signals
//     nothing (`PG_CTL_SKIPPED_ROOT`, whether or not root can read whose
//     process it is), says so and what to do, exits non-zero, and the
//     database is still running; then the account that started it stops it,
//     in a few seconds, `stopped` (pid 1 of the container never reaps it).
//
// REAL, as root, in a container (`node:24-bookworm`, uid 0): the real CLI,
// the real Postgres, an ordinary account created for the second case. It runs
// only where the job declares it (`NODAL_ROOT_PROBE=1`, the `root-refusal` job
// of `ci.yml`). Declared where the process is not root, every case is
// skipped, and the job's `expect-tests-ran --no-skip` names them.
//
// What the ordinary account runs gets THAT account's environment, never this
// process's (`accountEnv`): its home, its temporary folder and Nodal's home
// under it. This process's own folders are its test profile, made by mkdtemp
// and closed to other accounts; nothing of them is opened. What the account
// writes is removed by this file (`afterAll`), in a container that is thrown
// away after the job.

import { execFileSync, spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { findFreePort } from '../lib/ports.ts';
import { isPidRunning, livePostmasterPid } from '../lib/postgres.ts';
import { STOP_QUESTIONS_BUDGET_MS } from './cluster-probe.ts';

const PROBE = process.env['NODAL_ROOT_PROBE'] === '1';
// The `down` case creates a system account (useradd): only in GitHub Actions.
const IN_CI = process.env['GITHUB_ACTIONS'] === 'true';
const AS_ROOT =
  process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;
const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/detached-launcher.fixture.ts', import.meta.url));
const USER = 'nodalprobe';

/** The home `useradd --create-home` gave USER, read from the account database. */
function accountHome(): string {
  const home = execFileSync('getent', ['passwd', USER], { encoding: 'utf8' }).trim().split(':')[5];
  if (home === undefined || home === '') {
    throw new Error(`ACCOUNT_HOME_UNKNOWN: \`getent passwd ${USER}\` gave no home`);
  }
  return home;
}

/** The temporary folders `accountEnv` made, removed by `afterAll`. */
const accountTemps = new Set<string>();

/**
 * The environment of a process USER runs: its home, its temporary folder and
 * Nodal's home `nodalHome` under it, PATH by name. Never this process's.
 */
function accountEnv(nodalHome: string): NodeJS.ProcessEnv {
  const home = accountHome();
  const tmp = join(home, 'tmp');
  execFileSync('runuser', ['-u', USER, '--', 'mkdir', '-p', tmp]);
  accountTemps.add(tmp);
  return {
    PATH: process.env['PATH'],
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    NODALAI_HOME: nodalHome,
  };
}

/**
 * The database of `dataDir` stopped by the account that started it (root
 * cannot): what `stopCluster` answered, and how long it took. Asked again while
 * the system does not answer, within Q (stopRealCluster, #1330).
 */
async function stopAsTheAccount(dataDir: string): Promise<{ said: string; ms: number }> {
  const started = Date.now();
  const r = await execa(
    'runuser',
    [
      '-u',
      USER,
      '--',
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { stopCluster } = await import(${JSON.stringify(join(cliDir, 'src', 'lib', 'postgres.ts'))}); ` +
        `const { stopRealCluster } = await import(${JSON.stringify(join(cliDir, 'src', 'tests', 'cluster-probe.ts'))}); ` +
        `console.log(JSON.stringify(await stopRealCluster('the stop as the account', () => stopCluster(${JSON.stringify(dataDir)}, 60000), ${STOP_QUESTIONS_BUDGET_MS})));`,
    ],
    { cwd: cliDir, env: accountEnv(dirname(dataDir)), extendEnv: false, reject: false },
  );
  return {
    said: `${String(r.stdout).trim()}${r.stderr ? ` stderr: ${String(r.stderr)}` : ''}`,
    ms: Date.now() - started,
  };
}

const homes: string[] = [];
afterAll(async () => {
  for (const home of homes) {
    const dataDir = join(home, 'pg-data');
    if (livePostmasterPid(dataDir) !== null) await stopAsTheAccount(dataDir);
    rmSync(home, { recursive: true, force: true });
  }
  for (const tmp of accountTemps) rmSync(tmp, { recursive: true, force: true });
}, 150_000); // 120 s + 1 stop x Q (one home per run)

/** Every entry under `root`, itself included, with its type, owner and mode. */
function listing(root: string): string[] {
  const out: string[] = [];
  const walk = (path: string, rel: string): void => {
    const st = lstatSync(path);
    const kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
    out.push(`${rel} ${kind} uid=${st.uid} gid=${st.gid} mode=${(st.mode & 0o7777).toString(8)}`);
    if (st.isDirectory()) {
      for (const e of readdirSync(path).sort())
        walk(join(path, e), rel === '.' ? e : `${rel}/${e}`);
    }
  };
  walk(root, '.');
  return out;
}

/** The CLI, as root, on the install in `home`. */
async function cli(
  home: string,
  profile: string,
  ...args: string[]
): Promise<{ exitCode: number | undefined; stdout: string; stderr: string }> {
  const r = await execa(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: cliDir,
    // A profile of its own: `up` declares its home in the per-user registry of
    // installs (`nodal-instances.ts`, under `homedir()`, which is HOME
    // here), which is not this test's to write.
    env: { NODALAI_HOME: home, NODALAI_NO_BROWSER: '1', HOME: profile },
    extendEnv: true,
    reject: false,
    timeout: 240_000,
  });
  const plain = (s: unknown): string => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  return { exitCode: r.exitCode, stdout: plain(r.stdout), stderr: plain(r.stderr) };
}

describe.runIf(PROBE && AS_ROOT)(
  'the database and root (#1277) @cap:installer-et-demarrer/moteur',
  () => {
    it("`up` as root is refused before it writes anything, in Nodal's words", async () => {
      // The home and the profile side by side, both there before: the
      // registry of installs is written in the profile, beside the home, and
      // the first runs had it written before the refusal.
      const top = mkdtempSync(join(tmpdir(), 'nodal-root-up-'));
      homes.push(top);
      const home = join(top, 'home');
      const profile = join(top, 'profile');
      mkdirSync(home);
      mkdirSync(profile);
      const before = listing(top);

      const r = await cli(home, profile, 'up', '--skip-renderer-install');

      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(
        'EMBEDDED_POSTGRES_ROOT_REFUSED: nodal-agents was started as root, and its database cannot ' +
          'run as root: Postgres refuses to. Nothing was created. Run nodal-agents from an ordinary ' +
          'account.',
      );
      expect(`${r.stdout}\n${r.stderr}`).not.toMatch(/initdb|cannot be run as root/);
      // Nothing at all, in the home or beside it: no config, no pids/ or
      // logs/, no pg-data, no registry of installs in the profile; both keep
      // their owner and mode.
      expect(listing(top)).toEqual(before);
      expect(before).toHaveLength(3);
    }, 300_000);

    (IN_CI ? it : it.skip)(
      IN_CI
        ? '`down` as root on a stack an ordinary account started: nothing signalled, said, non-zero, the database still running'
        : "`down` as root on an ordinary account's stack: skipped, it creates a system account and runs only in CI (GITHUB_ACTIONS=true)",
      async () => {
        execFileSync('useradd', ['--create-home', USER], { stdio: 'ignore' });
        // Nodal's home of the account, under ITS home, made by the account.
        const home = join(accountHome(), 'nodal-home');
        execFileSync('runuser', ['-u', USER, '--', 'mkdir', home]);
        homes.push(home);
        const dataDir = join(home, 'pg-data');
        const port = await findFreePort('postgres', 26400);

        // The ordinary account starts its database, the way `up` does, and its
        // launcher leaves it running (`up --detach`).
        const launcher = spawn(
          'runuser',
          [
            '-u',
            USER,
            '--',
            process.execPath,
            '--import',
            'tsx',
            fixture,
            dataDir,
            String(port),
            'exits',
            String(STOP_QUESTIONS_BUDGET_MS),
          ],
          {
            cwd: cliDir,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: accountEnv(home),
          },
        );
        let said = '';
        launcher.stdout.on('data', (b: Buffer) => (said += b.toString()));
        launcher.stderr.on('data', (b: Buffer) => (said += b.toString()));
        const exited = new Promise<number | null>((resolve) => launcher.once('exit', resolve));
        const deadline = Date.now() + 240_000;
        while (!/READY pid=\d+/.test(said) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        const pid = Number(/READY pid=(\d+)/.exec(said)?.[1]);
        expect(Number.isInteger(pid), said).toBe(true);
        launcher.stdin.end('GO\n');
        expect(await exited).toBe(0);

        const r = await cli(home, join(home, 'user'), 'down');

        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain('PG_CTL_SKIPPED_ROOT');
        expect(r.stdout).toContain(
          `postgres (pid ${pid}) was NOT stopped — pg_ctl refuses to run as root.`,
        );
        expect(r.stdout).toContain(
          `postgres (pid ${pid}): pg_ctl refuses to run as root; not signalled. Run \`nodal-agents down\` from the account that started it`,
        );
        expect(r.stderr).not.toContain('PG_CTL_STOP_FAILED');
        expect(isPidRunning(pid)).toBe(true);
        expect(livePostmasterPid(dataDir)).toBe(pid);

        // Then the account that started it stops it. In this container pid 1
        // is `tail -f /dev/null`, which never reaps: the postmaster, once it
        // has exited, stays a zombie. The stop reads that as over. It used to
        // poll it until its budget ran out: 60325 ms and `still-running`,
        // kernel state Z (run 50452479982).
        const stop = await stopAsTheAccount(dataDir);
        expect({ said: stop.said, withinTenSeconds: stop.ms < 10_000 }).toEqual({
          said: JSON.stringify({ state: 'stopped', pid }),
          withinTenSeconds: true,
        });
        expect(livePostmasterPid(dataDir)).toBeNull();
      },
      330_000, // 300 s + 1 stop x Q
    );
  },
);
