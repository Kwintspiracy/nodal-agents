// down-fresh-install.pg.test.ts — a fresh start's three services, stopped by
// `down` (#767): Postgres (a REAL embedded cluster), and runner + web (stand-in
// processes recorded the way `up` records them, at the spawn).
//
// What identifies each one:
//   · Postgres — the data directory's own `postmaster.pid`, confirmed against a
//     fresh reading of the process table (`postgresProcessesForDataDir`);
//   · runner and web — the creation tick and executable name written by
//     `recordServiceTree` next to their pids.
// `down` must stop all three. The cluster lives under a temp NODALAI_HOME, never
// the owner's `~/.nodalai`, and is started under the machine-wide cluster lock.

import { afterAll, describe, expect, it, vi } from 'vitest';

const home = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-down-pg-'));
  fs.mkdirSync(path.join(dir, 'pids'), { recursive: true });
  process.env['NODALAI_HOME'] = dir;
  return dir;
});

import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
  type TestClusterEntry,
  untilAnswered,
  waitForDeath,
  watchProcess,
  type ProcessWatch,
} from '@nodal-agents/test-kit';
import { runDown } from '../commands/down.ts';
import { PG_DATA_DIR } from '../lib/config.ts';
import {
  livePostmasterPid,
  postgresProcessesForDataDir,
  resolvePgCtl,
  startEmbeddedPostgres,
} from '../lib/postgres.ts';
import { findFreePort } from '../lib/ports.ts';
import { readPids, recordServiceTree } from '../lib/processes.ts';
import { processTable } from './process-table-available.ts';
import { STOP_QUESTIONS_BUDGET_MS, downRealCluster } from './cluster-probe.ts';

// The down and the reading of the table go through the real system's questions
// (#1330), each within Q = STOP_QUESTIONS_BUDGET_MS (30 s, pinned in
// cluster-probe.test.ts). Each timeout is what it had, plus Q per question,
// written as a number.

const PASSWORD = 'nodalai-down-fresh-pw';
const port = await findFreePort('postgres', 25520);
const pgCtl = await resolvePgCtl();
const logDir = join(home, 'logs');

async function underClusterLock<T>(label: string, run: () => Promise<T>): Promise<T> {
  const entry: TestClusterEntry = registerTestCluster({ dataDir: PG_DATA_DIR, port, pgCtl });
  try {
    return await withPostgresClusterStart(label, run);
  } finally {
    unregisterTestCluster(entry);
  }
}

// Windows needs a readable process table for `down` to confirm anything.
const tableOk = process.platform !== 'win32' || processTable.available;

let clusterStarted = false;
const setup = await (async (): Promise<{ ok: boolean; reason: string }> => {
  if (!tableOk) return { ok: false, reason: 'the process table cannot be read here' };
  try {
    await underClusterLock('cli/down-fresh-install:start', async () => {
      await startEmbeddedPostgres(PG_DATA_DIR, port, PASSWORD, logDir);
    });
    clusterStarted = true;
    return { ok: true, reason: '' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
})();

if (!setup.ok) {
  console.warn(
    `\n[tests] SKIPPING the three-service down case: ${setup.reason}\n` +
      '        The runner/web half is proven without a cluster by down-fresh-record.test.ts.\n',
  );
}

const spawned: ChildProcess[] = [];
// What `down` stopped is read on the process the case holds, never on its
// number (#1284): once it has ended, its number may already name another
// process, which a reading by number would take for it, still running.
const held: ProcessWatch[] = [];

async function hold(pid: number): Promise<ProcessWatch> {
  const watch = await watchProcess(pid);
  held.push(watch);
  return watch;
}

afterAll(async () => {
  for (const child of spawned.splice(0)) {
    // Through its handle, never by number (#841): a stand-in is a lone process,
    // and `child.kill` does nothing once it has exited (killed by `down`, say),
    // when its pid may already belong to a stranger.
    child.kill('SIGKILL');
  }
  for (const watch of held.splice(0)) watch.release();
  if (clusterStarted && livePostmasterPid(PG_DATA_DIR) !== null) {
    await downRealCluster('the cleanup down', () => runDown()).catch(() => undefined);
  }
  rmSync(home, { recursive: true, force: true });
}, 150_000); // 120 s + 1 down x Q

describe('down after a fresh start stops Postgres, runner and web @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!setup.ok)(
    'all three are dead afterwards, and the record is cleared',
    async () => {
      const spawnIdle = (): ChildProcess => {
        const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        spawned.push(child);
        return child;
      };
      const runner = spawnIdle();
      const web = spawnIdle();
      const runnerHeld = await hold(runner.pid!);
      const webHeld = await hold(web.pid!);
      await recordServiceTree({ runner: runner.pid!, web: web.pid! });

      const pgPid = livePostmasterPid(PG_DATA_DIR);
      expect(pgPid, 'the cluster is up before down runs').not.toBeNull();
      const pgHeld = await hold(pgPid!);
      // Postgres is identified by its data dir, confirmed by the table.
      if (process.platform === 'win32') {
        // A reading bounded by the product (a PowerShell of 10 s): asked again
        // while it did not answer (`read: false`), never asserted to answer
        // within that bound (#1330).
        const reading = await untilAnswered(
          'the reading of the process table',
          () => postgresProcessesForDataDir(),
          (r) => !r.read,
          STOP_QUESTIONS_BUDGET_MS,
        );
        expect(reading.read).toBe(true);
        expect(reading.owned).toContain(pgPid);
      }

      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await downRealCluster('the down under test', () => runDown());
      } finally {
        out.mockRestore();
      }

      expect((await waitForDeath(runnerHeld, 15_000)).dead).toBe(true);
      expect((await waitForDeath(webHeld, 15_000)).dead).toBe(true);
      expect((await waitForDeath(pgHeld, 30_000)).dead).toBe(true);
      expect(livePostmasterPid(PG_DATA_DIR)).toBeNull();
      expect(readPids()).toEqual({});
    },
    300_000, // 240 s + the reading and the down x Q
  );
});
