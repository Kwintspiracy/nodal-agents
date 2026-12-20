// postgres-logging.pg.test.ts — a REAL embedded cluster, and the log it now
// keeps (issue #111).
//
// `pg-logging.test.ts` proves the settings we write, everywhere and without
// skipping. This proves that a postmaster READS them and acts on them, which is
// a different fact and the one that failed on 2026-09-15: the configuration was
// plausible, the log did not exist.
//
// The last case is the incident itself, reproduced: a backend killed from
// OUTSIDE. From inside the cluster that looks exactly like the `57P02` the
// runner logged twice that day — "terminating connection because of crash of
// another server process" — and the only thing that can tell it apart from a
// genuine segfault is the postmaster's own line naming the pid it reaped.
//
// The cluster is started by `embedded-postgres-available.ts`, which also
// decides whether this machine can run these cases at all, and says so out loud
// when it cannot. See that file for the whole of that argument.

import { describe, it, expect, afterAll } from 'vitest';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createClient, sql } from '@nodal-agents/db';
import { watchProcess } from '@nodal-agents/test-kit';
import { embeddedPostgres } from './embedded-postgres-available.ts';
import { STOP_QUESTIONS_BUDGET_MS, stopTestCluster } from './cluster-probe.ts';
import { CLUSTER_STOP_BUDGET_MS } from '../lib/postgres.ts';

const canStartCluster = embeddedPostgres.available;
if (!canStartCluster) {
  console.warn(
    '\n[tests] SKIPPING the real-cluster logging cases. The logging SETTINGS are\n' +
      '        still proven, unconditionally, by pg-logging.test.ts.\n',
  );
}

// The budget is EXPLICIT because `apps/cli/vitest.config.ts` sets none, so
// vitest's 10s default applied here — and stopping a cluster means
// `pg_ctl stop -m fast`, which returns only once the postmaster has rolled back
// and detached its shared memory. It ran past 10s on the Linux runner and
// failed the whole file after every one of its cases had already passed.
//
// And the budget is now ENFORCED HERE rather than by the hook timing out, which
// is a different thing entirely. On the Linux runner, twice on 2026-09-16, that
// stop did not return at all: every case had passed, the third one had killed a
// backend from outside, and `pg_ctl stop -m fast` sat there while the postmaster
// went through the crash recovery that same case provoked. The hook then died
// anonymously at 120s — "Hook timed out" and not one word about which of its two
// lines hung.
//
// A teardown asserts nothing. Its job is to leave the machine clean and to SAY
// what it could not clean, so the next reader starts from a fact instead of a
// stopwatch. The temp directory is removed either way; on a runner that is the
// end of it, and on a developer's machine the printed line names the cluster
// that is still up.
//
// The race runs longer than the stop's own budget (CLUSTER_STOP_BUDGET_MS):
// the stop then always answers first, and what is printed is what it found
// (its StopResult), never only that the race ran out.
// Plus the budget of the stop's questions: it is asked again while the system
// does not answer (stopTestCluster, #1330).
const STOP_BUDGET_MS = CLUSTER_STOP_BUDGET_MS + 15_000 + STOP_QUESTIONS_BUDGET_MS;

afterAll(async () => {
  const handle = embeddedPostgres.handle;
  if (handle) {
    const began = Date.now();
    const stopped = await Promise.race([
      stopTestCluster(handle).then(
        () => true,
        (err: unknown) => {
          console.warn(`\n[tests] ${err instanceof Error ? err.message : String(err)}\n`);
          return true;
        },
      ),
      new Promise<boolean>((r) => setTimeout(() => r(false), STOP_BUDGET_MS)),
    ]);
    if (!stopped) {
      console.warn(
        `\n[tests] pg_ctl stop did not return within ${STOP_BUDGET_MS / 1000}s ` +
          `(waited ${Date.now() - began}ms). The data directory below is removed anyway;\n` +
          `        a postmaster may still be running against ${embeddedPostgres.root}.\n`,
      );
    }
  }
  rmSync(embeddedPostgres.root, { recursive: true, force: true });
}, 150_000); // 120 s + 1 stop x Q (30 s)

/** The `(PID n)` fragment of the postmaster's reap line, exact on the number. */
function pidLineRegExp(pid: number): RegExp {
  return new RegExp(`\\(PID ${pid}\\)`);
}

/** Everything the cluster has written so far, all files concatenated. */
function logText(): string {
  let out = '';
  for (const name of readdirSync(embeddedPostgres.logDir)) {
    out += readFileSync(join(embeddedPostgres.logDir, name), 'utf-8');
  }
  return out;
}

/** One new connection, answered within 5 s, then closed; rejects otherwise. */
async function acceptsConnection(url: string): Promise<void> {
  const { db, close } = createClient(url, { max: 1 });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.execute(sql`SELECT 1`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('no answer within 5 s')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await close().catch(() => {});
  }
}

/** Poll until `check` sees what it is waiting for, or give up. */
async function until(check: () => boolean, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    try {
      if (check()) return true;
    } catch {
      /* the directory may not exist yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

describe('the embedded cluster keeps its own log @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!canStartCluster)(
    'writes into a log directory of its own rather than nowhere',
    async () => {
      // The collector opens its first file at startup and writes the "database
      // system is ready" line into it. Before #111 this directory did not exist
      // at all — neither here nor under pg-data.
      // Waited for the very line asserted: "any content" is present before the
      // next line is flushed, so waiting on that and reading once is the race.
      const ready = await until(
        () => /database system is ready to accept connections/.test(logText()),
        30_000,
      );
      expect(ready, logText()).toBe(true);
    },
    60_000,
  );

  it.skipIf(!canStartCluster)('stamps every line with a pid and a millisecond timestamp', () => {
    // `log_line_prefix = '%m [%p] …'`. Without the pid there is nothing to
    // match a process table against, which is the whole of the attribution
    // problem in #111.
    expect(logText()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}[^[]*\[\d+\]/m);
  });

  it.skipIf(!canStartCluster)(
    'records the pid of a backend killed from outside, and how it died',
    async () => {
      // THE 2026-09-15 incident, reproduced. A backend is killed by the OS, the
      // postmaster reaps it and writes the line that says so. Until this PR the
      // runner's `57P02` was the only trace anywhere, and it names nothing.
      const handle = embeddedPostgres.handle;
      if (!handle) expect.fail('POSTGRES_NOT_STARTED — the probe reported a cluster and gave none');

      // One connection, so the pid we read is the pid we then kill.
      const { db, close } = createClient(handle.url, { max: 1 });
      const rows = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{
        pid: number | string;
      }>;
      const backendPid = Number(rows[0]?.pid);
      expect(Number.isInteger(backendPid)).toBe(true);

      // SIGKILL is TerminateProcess on Windows — the same thing a stray
      // `taskkill /F` does, which is what issue #100 suspects happened here.
      // Through a watch, never the bare number (#841); if the backend is
      // already gone nothing is sent, and the assertion below is the judge.
      const backend = await watchProcess(backendPid);
      try {
        backend.kill('SIGKILL');
      } finally {
        backend.release();
      }
      await close().catch(() => {});

      // Built once for the wait and the order search: two copies drifted (in a
      // template literal `\(` is just `(`, so the search matched `(PID 1234)`
      // for pid 123). Escaped parens bound the number exactly.
      const pidLine = pidLineRegExp(backendPid);
      const named = await until(() => pidLine.test(logText()), 60_000);
      expect(named, logText()).toBe(true);
      // And the postmaster's own account of the aftermath, which is the
      // sentence whose absence made the incident unattributable. The
      // postmaster writes it AFTER the line naming the pid: read right after
      // that one, the log may not hold it yet (red once on CI, 04/10, the
      // first line present and the second not). Waited for like the first.
      const aftermath = await until(
        () => /terminating any other active server processes/.test(logText()),
        60_000,
      );
      expect(aftermath, logText()).toBe(true);
      // Order, from one snapshot of the real log.
      const log = logText();
      const pidAt = log.search(pidLine);
      expect(pidAt, `pid line not found in the log snapshot:\n${log}`).toBeGreaterThanOrEqual(0);
      const aftermathAt = log.search(/terminating any other active server processes/);
      expect(aftermathAt, log).toBeGreaterThan(pidAt);

      // The case ends once the cluster has finished the recovery the kill
      // began: a new connection is accepted. This file proves the log; what a
      // stop does when it lands during a recovery is another subject (#1302),
      // and the teardown must not meet it by accident.
      const RECOVERY_BUDGET_MS = 60_000;
      const recoveryDeadline = Date.now() + RECOVERY_BUDGET_MS;
      let lastRefusal = 'no attempt';
      let accepted = false;
      while (!accepted && Date.now() < recoveryDeadline) {
        accepted = await acceptsConnection(handle.url).then(
          () => true,
          (err: unknown) => {
            lastRefusal = err instanceof Error ? err.message : String(err);
            return false;
          },
        );
        if (!accepted) await new Promise((r) => setTimeout(r, 250));
      }
      expect(
        accepted,
        `the cluster accepted no connection within ${RECOVERY_BUDGET_MS / 1000} s after the kill ` +
          `(last refusal: ${lastRefusal})\n${logText()}`,
      ).toBe(true);
    },
    240_000,
  );
});
