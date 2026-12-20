// postgres-start-refused.pg.test.ts — a start that Postgres itself refuses is
// said at once, with the line Postgres wrote for THAT start, and leaves no
// postmaster behind.
//
// Since #1263 (A1) the start is `pg_ctl start -w`, and what a refused start
// says is assembled by `startCluster`: pg_ctl's own words, then what the start
// log and the collector's files gained since the start began. That text is
// proven on a fake pg_ctl in `postgres-launch.test.ts`; this file proves it on
// a real one. The refusal is a line Postgres does not know in its own
// `postgresql.conf`: the same refusal on every system, written by the
// postmaster before it opens anything, so pg_ctl sees it die and returns.
//
// "For THAT start": the same cluster is refused twice, by two different lines.
// The second refusal's text must name its own line and not the first's, which
// is still in the same start log; and the FATAL it quotes must carry the pid of
// the postmaster that named the second line.
//
// Each text also ends with what the start's catch found when it asked the
// database to stop (`withDatabaseState`). It is the one catch of the start, so
// the same one runs when the postmaster pg_ctl started cannot be identified
// (EMBEDDED_POSTGRES_UNIDENTIFIED, proven state by state in stop-cluster.test.ts).

import { afterAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
  type TestClusterEntry,
} from '@nodal-agents/test-kit';
import { resolvePgCtl, startEmbeddedPostgres, livePostmasterPid } from '../lib/postgres.ts';
import { findFreePort } from '../lib/ports.ts';
import { PG_CTL_START_TIMEOUT_S } from '../lib/postgres-launch.ts';
import { stopRealCluster } from './cluster-probe.ts';

// Every stop of a database here goes through stopRealCluster (#1330): asked
// again while the system does not answer, within Q = STOP_QUESTIONS_BUDGET_MS
// (30 s, pinned in cluster-probe.test.ts). A case that stops one has what it
// had, plus Q, written as a number so that the test keeps its form.

const root = mkdtempSync(join(tmpdir(), 'nodal-pg-start-refused-'));
const port = await findFreePort('postgres', 25540);
const pgCtl = await resolvePgCtl();
const PASSWORD = 'nodal-start-refused-test-password';
const dataDir = join(root, 'pg-data');
const logDir = join(root, 'logs');
const conf = join(dataDir, 'postgresql.conf');

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * One start under the machine's cluster lock, registered while it may live; a
 * started cluster is stopped. Returns how long `startEmbeddedPostgres` itself
 * took to answer, the wait for the lock left out: a loaded machine makes that
 * wait long, and it says nothing of the start.
 */
async function startOnce(): Promise<{ startMs: number }> {
  const entry: TestClusterEntry = registerTestCluster({ dataDir, port, pgCtl });
  try {
    return await withPostgresClusterStart('cli/postgres-start-refused', async () => {
      const began = Date.now();
      let handle: Awaited<ReturnType<typeof startEmbeddedPostgres>>;
      try {
        handle = await startEmbeddedPostgres(dataDir, port, PASSWORD, logDir);
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
          startMs: Date.now() - began,
        });
      }
      const startMs = Date.now() - began;
      expect((await stopRealCluster(`the stop of ${dataDir}`, () => handle.stop())).state).toBe(
        'stopped',
      );
      return { startMs };
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

/** A start Postgres refuses: its error, and how long `startEmbeddedPostgres` took to give it. */
async function refusedStart(): Promise<{ message: string; tookMs: number }> {
  try {
    await startOnce();
  } catch (err) {
    const tookMs = (err as { startMs?: unknown }).startMs;
    if (typeof tookMs !== 'number') throw err;
    return { message: err instanceof Error ? err.message : String(err), tookMs };
  }
  throw new Error('the start succeeded, with a postgresql.conf Postgres should refuse');
}

const setup = await (async (): Promise<{ ok: boolean; reason: string }> => {
  try {
    await startOnce();
    return { ok: true, reason: '' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
})();
if (!setup.ok) console.warn(`\n[tests] SKIPPING the refused start cases: ${setup.reason}\n`);

/** The pid in `[pid]` on the line of `text` that matches `line`, or null. */
function pidOnLine(text: string, line: RegExp): number | null {
  const found = text.split(/\r?\n/).find((l) => line.test(l));
  const pid = found?.match(/\[(\d+)\]/)?.[1];
  return pid === undefined ? null : Number(pid);
}

const FATAL = /FATAL:\s+configuration file ".*postgresql\.conf" contains errors/;
// The start's catch asked for the database to stop, and says what it found:
// Postgres had already given up, so nothing was running.
const STATE = /\n {2}The database was not running: [^\n]+\.$/;
const unknown = (name: string): RegExp =>
  new RegExp(`LOG:\\s+unrecognized configuration parameter "${name}"`);

describe('a start Postgres refuses @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!setup.ok)(
    'is said at once, with the FATAL line of THAT start, and leaves no postmaster',
    async () => {
      const original = readFileSync(conf, 'utf-8');
      try {
        appendFileSync(conf, '\nnodal_refusal_first = on\n');
        const first = await refusedStart();
        expect(first.message).toMatch(
          /^Postgres start failed: pg_ctl could not start the database/,
        );
        expect(first.message).toMatch(unknown('nodal_refusal_first'));
        expect(first.message).toMatch(FATAL);
        expect(first.message).toMatch(STATE);
        expect(first.tookMs).toBeLessThan((PG_CTL_START_TIMEOUT_S * 1000) / 3);
        expect(livePostmasterPid(dataDir)).toBeNull();

        writeFileSync(conf, `${original}\nnodal_refusal_second = on\n`);
        const second = await refusedStart();
        expect(second.message).toMatch(unknown('nodal_refusal_second'));
        // The first refusal is still in the same start log: this text is what
        // the second start wrote, and only that.
        expect(second.message).not.toMatch(unknown('nodal_refusal_first'));
        expect(second.message).toMatch(FATAL);
        expect(second.message).toMatch(STATE);
        const named = pidOnLine(second.message, unknown('nodal_refusal_second'));
        expect(named).not.toBeNull();
        expect(pidOnLine(second.message, FATAL)).toBe(named);
        expect(second.tookMs).toBeLessThan((PG_CTL_START_TIMEOUT_S * 1000) / 3);
        expect(livePostmasterPid(dataDir)).toBeNull();
      } finally {
        writeFileSync(conf, original);
      }
      // Nothing the refusals left stands in the way of the next start.
      await startOnce();
      expect(livePostmasterPid(dataDir)).toBeNull();
    },
    270_000, // 240 s + 1 stop x Q
  );
});
