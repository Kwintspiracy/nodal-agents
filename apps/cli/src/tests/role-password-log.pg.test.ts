// role-password-log.pg.test.ts — the password `up` gives an existing
// database never reaches the server's log, and a password Nodal cannot answer
// for is refused before the role is touched (#1282).
//
// On a REAL cluster, started by the CLI's own function (`startEmbeddedPostgres`,
// which runs `ensureRolePassword`), never through `nodal-agents up`: each case
// creates a cluster with the shipped password, as an install made before the
// per-install password left it, then starts it again with an install
// password, as `up` does. What is asserted is read from the outside: the
// files of the cluster's log folder, logins on its port, pg_authid.
//
//   1. the statement that moves the role FAILS (the role is made read-only):
//      the log holds that failed ALTER ROLE, with the verifier, and the
//      password in none of its files;
//   2. the move succeeds: the new password opens, the shipped one is refused,
//      pg_authid holds a SCRAM-SHA-256 verifier, and the log has no password;
//   3. a password the server normalises before it checks it (SASLprep, in
//      `scram_verify_plain_password`), outside printable ASCII: refused BEFORE
//      the role is touched, the start fails NOT_SET, no ALTER ROLE reaches the
//      log, pg_authid is unchanged, and the shipped password still opens.
//
// Skipped only where a real cluster cannot start AND none is required
// (`embedded-postgres-available.ts`); in the CI (NODAL_REAL_POSTGRES=1) a
// failed start is an error.

import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  installedPorts,
  pickFreePort,
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
} from '@nodal-agents/test-kit';
import {
  EmbeddedPostgresPasswordError,
  LEGACY_PG_PASSWORD,
  installSession,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
} from '../lib/postgres.ts';
import { embeddedPostgres } from './embedded-postgres-available.ts';
import { stopTestCluster } from './cluster-probe.ts';

// Every stop of a cluster here goes through stopRealCluster (#1330), by
// stopTestCluster: asked again while the system does not answer, within
// Q = STOP_QUESTIONS_BUDGET_MS (30 s, pinned in cluster-probe.test.ts). Each
// timeout is what it had, plus Q per stop, written as a number.

// The probe's cluster answered the question; each case starts its own.
try {
  if (embeddedPostgres.handle) await stopTestCluster(embeddedPostgres.handle);
} catch (err) {
  throw new Error(
    `the probe's cluster could not be stopped (${err instanceof Error ? err.message : String(err)}): ` +
      `a postmaster may still be running against ${embeddedPostgres.root}`,
  );
}

const root = mkdtempSync(join(tmpdir(), 'nodal-pg-role-password-'));
const pgCtl = await resolvePgCtl();

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(embeddedPostgres.root, { recursive: true, force: true });
});

const SKIP_REASON = embeddedPostgres.available
  ? ''
  : ` [SKIPPED: this machine did not start a real cluster: ${embeddedPostgres.reason}]`;

interface Install {
  dataDir: string;
  logDir: string;
  port: number;
}

async function newInstall(name: string): Promise<Install> {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  return {
    dataDir: join(home, 'pg-data'),
    logDir: join(home, 'logs', 'postgres'),
    port: await pickFreePort(installedPorts()),
  };
}

type Handle = Awaited<ReturnType<typeof startEmbeddedPostgres>>;

/** Start the install's cluster with `password` through the CLI's function, run `use`, stop it. */
async function startOnce<T>(
  install: Install,
  password: string,
  use: (handle: Handle) => Promise<T>,
): Promise<T> {
  const entry = registerTestCluster({ dataDir: install.dataDir, port: install.port, pgCtl });
  try {
    return await withPostgresClusterStart('cli/role-password-log', async () => {
      const handle = await startEmbeddedPostgres(
        install.dataDir,
        install.port,
        password,
        install.logDir,
      );
      try {
        return await use(handle);
      } finally {
        await stopTestCluster(handle);
      }
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

/** A start expected to fail: its error, after the cluster it began is checked gone. */
async function failedStart(
  install: Install,
  password: string,
): Promise<EmbeddedPostgresPasswordError> {
  let caught: unknown = null;
  try {
    await startOnce(install, password, async () => undefined);
  } catch (err) {
    caught = err;
  }
  expect(livePostmasterPid(install.dataDir), 'the failed start stopped its cluster').toBeNull();
  if (!(caught instanceof EmbeddedPostgresPasswordError)) {
    throw new Error(
      `expected an EmbeddedPostgresPasswordError, got ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  return caught;
}

/** A login as the install's role: `in`, or the SQLSTATE (or message) that refused it. */
async function login(port: number, password: string): Promise<string> {
  const s = installSession(port, password, 'postgres');
  try {
    await s.connect();
    return 'in';
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : String(err);
  } finally {
    await s.end().catch(() => undefined);
  }
}

/** Run one statement as the role, with `password`. */
async function asRole(port: number, password: string, sql: string): Promise<unknown> {
  const s = installSession(port, password, 'postgres');
  try {
    await s.connect();
    return await s.query(sql);
  } finally {
    await s.end().catch(() => undefined);
  }
}

/** Every file of the log folder, by name, read as text. */
function logFiles(logDir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(logDir, { recursive: true }) as string[]) {
    const path = join(logDir, name);
    if (statSync(path).isFile()) files.set(name, readFileSync(path, 'utf8'));
  }
  return files;
}

/** The names of the log files that hold `value`; with at least one file read. */
function filesHolding(logDir: string, value: string): string[] {
  const files = logFiles(logDir);
  expect(files.size, `log files in ${logDir}`).toBeGreaterThan(0);
  return [...files].filter(([, text]) => text.includes(value)).map(([name]) => name);
}

/** A fresh install password, as `up` mints one (apps/cli/src/commands/up.ts). */
function mintedPassword(): string {
  return randomBytes(24).toString('base64url');
}

describe.skipIf(SKIP_REASON !== '')(
  `the install password never reaches the database log, and a password Nodal cannot answer for is refused before the role is touched${SKIP_REASON} @cap:installer-et-demarrer/moteur`,
  () => {
    it('1. the ALTER ROLE that moves the role fails: the log holds that failed statement, with the verifier, and the password in none of its files', async () => {
      const install = await newInstall('alter-fails');
      const password = mintedPassword();
      // An install made before the per-install password; its role then made
      // read-only, so that the statement moving it fails on the server.
      await startOnce(install, LEGACY_PG_PASSWORD, async () => {
        await asRole(
          install.port,
          LEGACY_PG_PASSWORD,
          'ALTER ROLE nodalai SET default_transaction_read_only = on',
        );
      });

      const err = await failedStart(install, password);
      expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
      expect(err.message).toContain('SQLSTATE 25006');
      expect(err.message).not.toContain(password);

      // The fact: the password is in no file of the folder.
      expect(filesHolding(install.logDir, password)).toEqual([]);
      // The witness: the failed statement IS in the log, with its text, and it
      // carries the verifier. Without it, the absence above would prove nothing.
      expect(filesHolding(install.logDir, 'read-only transaction')).not.toEqual([]);
      expect(
        filesHolding(install.logDir, "ALTER ROLE nodalai PASSWORD 'SCRAM-SHA-256$4096:"),
      ).not.toEqual([]);
    }, 330_000); // 300 s + 1 stop x Q

    it('2. the move succeeds: the new password opens, the shipped one is refused, pg_authid holds a verifier, and the log holds no password', async () => {
      const install = await newInstall('alter-succeeds');
      const password = mintedPassword();
      await startOnce(install, LEGACY_PG_PASSWORD, async () => undefined);

      const seen = await startOnce(install, password, async (handle) => ({
        passwordReplaced: handle.passwordReplaced,
        withNew: await login(install.port, password),
        withShipped: await login(install.port, LEGACY_PG_PASSWORD),
        stored: (
          (await asRole(
            install.port,
            password,
            "SELECT rolpassword FROM pg_authid WHERE rolname = 'nodalai'",
          )) as Array<{ rolpassword: string }>
        )[0]?.rolpassword.slice(0, 19),
      }));
      expect(seen).toEqual({
        passwordReplaced: true,
        withNew: 'in',
        withShipped: '28P01',
        stored: 'SCRAM-SHA-256$4096:',
      });
      expect(livePostmasterPid(install.dataDir)).toBeNull();
      expect(filesHolding(install.logDir, password)).toEqual([]);

      // And the next start finds the role on the install's password: nothing to move.
      expect(await startOnce(install, password, async (h) => h.passwordReplaced)).toBe(false);
    }, 390_000); // 300 s + 3 stops x Q

    it('3. a password the server normalises (SASLprep), outside printable ASCII: refused BEFORE the role is touched, no ALTER ROLE in the log, pg_authid unchanged, and the shipped password still opens', async () => {
      const install = await newInstall('normalised');
      // e + U+0301 (combining acute): NFKC, in pg_saslprep, composes it.
      const tail = mintedPassword();
      const password = `cafe\u0301-${tail}`;
      const READ = "SELECT rolpassword FROM pg_authid WHERE rolname = 'nodalai'";
      const storedBefore = await startOnce(
        install,
        LEGACY_PG_PASSWORD,
        async () =>
          (
            (await asRole(install.port, LEGACY_PG_PASSWORD, READ)) as Array<{ rolpassword: string }>
          )[0]?.rolpassword,
      );
      expect(storedBefore).toMatch(/^SCRAM-SHA-256\$/);

      const err = await failedStart(install, password);
      expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
      expect(err.message).toContain('outside printable ASCII');
      expect(err.message).toContain('nothing was changed');
      expect(err.message).not.toContain(tail);

      // Nothing reached the role: no ALTER ROLE was sent, so none is in the log.
      expect(filesHolding(install.logDir, 'ALTER ROLE')).toEqual([]);
      // Searched by its ASCII part: the log's encoding is the server's.
      expect(filesHolding(install.logDir, tail)).toEqual([]);

      // The database is as the start found it: the same stored form, the
      // shipped password opens, the refused one does not.
      const seen = await startOnce(install, LEGACY_PG_PASSWORD, async (handle) => ({
        passwordReplaced: handle.passwordReplaced,
        withShipped: await login(install.port, LEGACY_PG_PASSWORD),
        withRefused: await login(install.port, password),
        stored: (
          (await asRole(install.port, LEGACY_PG_PASSWORD, READ)) as Array<{ rolpassword: string }>
        )[0]?.rolpassword,
      }));
      expect(seen).toEqual({
        passwordReplaced: false,
        withShipped: 'in',
        withRefused: '28P01',
        stored: storedBefore,
      });
    }, 360_000); // 300 s + 2 stops x Q
  },
);
