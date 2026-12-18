// postgres-password.pg.test.ts — the embedded database gets the install's
// password before it is created, and `up` stops when it cannot set it.
//
// Every case runs the REAL `nodal-agents up` (`src/index.ts up`, through tsx)
// in a child process, against a REAL embedded cluster, in a temporary
// NODALAI_HOME with a temporary user profile (the per-user instance registry
// lives under it). Ports are chosen free by the test, away from the owner's
// stack. What is asserted is read from the outside: config.json on disk, a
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

import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
} from '@nodal-agents/test-kit';
import { createClient } from '@nodal-agents/db';
import {
  LEGACY_PG_PASSWORD,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
  stopOrphanPostgres,
} from '../lib/postgres.ts';
import { findFreePort, isPortBindable } from '../lib/ports.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'nodal-pg-password-'));
const pgCtl = await resolvePgCtl();

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Install {
  home: string;
  dataDir: string;
  ports: { web: number; runner: number; postgres: number };
}

let nextPort = 26300;
async function newInstall(name: string): Promise<Install> {
  const home = join(root, name);
  mkdirSync(join(home, 'user'), { recursive: true });
  const postgres = await findFreePort(nextPort);
  const runner = await findFreePort(postgres + 1);
  const web = await findFreePort(runner + 1);
  nextPort = web + 1;
  return { home, dataDir: join(home, 'pg-data'), ports: { web, runner, postgres } };
}

function writeInstallConfig(install: Install, postgresPassword?: string): void {
  writeFileSync(
    join(install.home, 'config.json'),
    JSON.stringify({
      ports: install.ports,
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
    port: install.ports.postgres,
    pgCtl,
  });
  try {
    await withPostgresClusterStart('cli/postgres-password:shipped', async () => {
      const handle = await startEmbeddedPostgres(
        install.dataDir,
        install.ports.postgres,
        LEGACY_PG_PASSWORD,
        join(install.home, 'logs', 'postgres'),
      );
      try {
        if (prepare)
          expect(await login(install.ports.postgres, LEGACY_PG_PASSWORD, prepare)).toBe('in');
      } finally {
        await handle.stop();
      }
    });
  } finally {
    unregisterTestCluster(entry);
  }
  expect(livePostmasterPid(install.dataDir)).toBeNull();
}

interface UpRun {
  exitCode: number | null;
  output: string;
  /** True when `until` held before the launcher exited. */
  reached: boolean;
  /** True when anything listened on the runner or web port after the run. */
  servicesListened: boolean;
}

/**
 * Run `nodal-agents up` on this install. `watch` is called every 25 ms while it
 * runs. When `until` holds — or two seconds after the launcher said "Postgres
 * ready", whichever comes first — the cluster is stopped by its own lockfile
 * (`pg_ctl stop`), so the launcher fails at its next database step, the
 * migrations, and never reaches the runner or the web. A launcher still alive a
 * minute later is killed with its whole tree.
 */
async function runUp(
  install: Install,
  opts: { watch?: () => Promise<void>; until?: () => Promise<boolean>; timeoutMs?: number } = {},
): Promise<UpRun> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = install.home;
  env['USERPROFILE'] = join(install.home, 'user');
  env['HOME'] = join(install.home, 'user');

  const entry = registerTestCluster({
    dataDir: install.dataDir,
    port: install.ports.postgres,
    pgCtl,
  });
  try {
    return await withPostgresClusterStart('cli/postgres-password:up', async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'up'], {
        cwd: cliDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let output = '';
      child.stdout.on('data', (b: Buffer) => (output += b.toString()));
      child.stderr.on('data', (b: Buffer) => (output += b.toString()));
      let exitCode: number | null | undefined;
      const exited = new Promise<void>((resolve) =>
        child.once('exit', (code) => {
          exitCode = code;
          resolve();
        }),
      );

      let reached = false;
      let readyAt: number | null = null;
      const deadline = Date.now() + (opts.timeoutMs ?? 150_000);
      while (exitCode === undefined && Date.now() < deadline) {
        await opts.watch?.();
        if (opts.until && (await opts.until())) {
          reached = true;
          break;
        }
        if (readyAt === null && output.includes('Postgres ready on port')) readyAt = Date.now();
        if (readyAt !== null && Date.now() - readyAt > 2_000) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      // Teardown: the cluster first, gracefully, then the launcher.
      const pid = livePostmasterPid(install.dataDir);
      if (pid !== null) await stopOrphanPostgres(pid, install.dataDir);
      const settled = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 60_000)),
      ]);
      if (!settled) {
        if (process.platform === 'win32' && child.pid !== undefined) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
        await exited;
      }
      const servicesListened =
        !(await isPortBindable(install.ports.runner)) || !(await isPortBindable(install.ports.web));
      return { exitCode: exitCode ?? null, output, reached, servicesListened };
    });
  } finally {
    unregisterTestCluster(entry);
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
        expect(run.servicesListened).toBe(false);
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

      const run = await runUp(install, {
        until: async () => {
          const pw = configPassword(install);
          return pw !== undefined && (await login(install.ports.postgres, pw)) === 'in';
        },
      });

      expect(run.reached, run.output).toBe(true);
      expect(run.servicesListened).toBe(false);
      expect(run.output).toContain('Postgres ready on port');
      expect(run.output).toContain("Replaced the database's original password");
      // Re-read after the run: the password config.json names opens the role,
      // and the shipped one no longer does.
      await withClusterAgain(install, async () => {
        expect(await login(install.ports.postgres, configPassword(install)!)).toBe('in');
        expect(await login(install.ports.postgres, LEGACY_PG_PASSWORD)).toBe('28P01');
      });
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
      expect(run.servicesListened).toBe(false);
      expect(configPassword(install)).toBe(written);
      await withClusterAgain(install, async () => {
        expect(await login(install.ports.postgres, written)).toBe('in');
        expect(await login(install.ports.postgres, LEGACY_PG_PASSWORD)).toBe('28P01');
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
      expect(run.servicesListened).toBe(false);
      expect(configPassword(install)).toBe(written);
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
      // Nothing is left running: the cluster it started is stopped, and neither
      // the runner nor the web listens on its port.
      expect(livePostmasterPid(install.dataDir)).toBeNull();
      expect(await isPortBindable(install.ports.runner)).toBe(true);
      expect(await isPortBindable(install.ports.web)).toBe(true);
      expect(await isPortBindable(install.ports.postgres)).toBe(true);
    }, 300_000);
  },
);

/**
 * Start the install's cluster again, in this process, with the password
 * config.json holds, to read the role from the outside; then stop it.
 */
async function withClusterAgain(install: Install, read: () => Promise<void>): Promise<void> {
  const entry = registerTestCluster({
    dataDir: install.dataDir,
    port: install.ports.postgres,
    pgCtl,
  });
  try {
    const handle = await withPostgresClusterStart('cli/postgres-password:reread', () =>
      startEmbeddedPostgres(
        install.dataDir,
        install.ports.postgres,
        configPassword(install)!,
        join(install.home, 'logs', 'postgres'),
      ),
    );
    try {
      await read();
    } finally {
      await handle.stop();
    }
  } finally {
    unregisterTestCluster(entry);
  }
  expect(livePostmasterPid(install.dataDir)).toBeNull();
}
