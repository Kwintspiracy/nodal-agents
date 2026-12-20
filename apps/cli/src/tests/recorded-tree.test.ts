// recorded-tree.test.ts — the tree captured at startup, and the sweep that
// uses it later.
//
// The bug this closes (case 3a, external validation 2026-08-21): Ctrl+C left a
// Next server holding :3000, and the next `up` reported it as an orphan. The
// earlier fix snapshotted descendants at kill time, which is too late — Windows
// delivers Ctrl+C to the whole console group at once, so the intermediate
// process is already dying when our handler walks the tree, and a dead parent
// leaves no parent/child edge to follow. The survivor's recorded parent (26256)
// was neither pid we had announced, which is what gave the middle link away.
//
// So the tree is recorded while everything is healthy and swept from that
// record afterwards. The dangerous part of doing it that way is acting on a
// stale pid — Windows recycles pid numbers — and that is what most of these
// cases pin down.
//
// Real processes throughout: the whole point is what the OS actually reports.

import { afterEach, describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mustDie, watchRegistry } from '@nodal-agents/test-kit';
import {
  processSnapshotWin,
  sweepRecordedChildren,
  isPidAlive,
  lastSnapshotFailure,
  type PidFile,
  type ProcessRecord,
} from '../lib/processes.ts';

import { processTable } from './process-table-available.ts';
import {
  TABLE_QUESTIONS_BUDGET_MS,
  readTableUntilAnswered,
  untilTableAnswers,
} from './table-question.ts';

const onWindows = process.platform === 'win32';
// Needs BOTH: the right OS, and an OS that will actually answer. See
// process-table-available.ts — GitHub's Windows runner will not.
const canReadProcessTable = onWindows && processTable.available;

// A PowerShell start-up plus a WMI enumeration runs ~0.5s warm and past 5s on a
// cold CI runner. Budgets are sized for the cold runner.
const WMI_BUDGET_MS = 60_000;

// Each reading of the table goes through table-question.ts (#1330): asked again
// while the table does not answer, within QT = TABLE_QUESTIONS_BUDGET_MS (60 s,
// pinned in table-question.test.ts). A case has what it had, plus QT per
// question.
const QT = TABLE_QUESTIONS_BUDGET_MS;

// Each process is held from its spawn (#1319): its death is read on the
// process held, never on its number, which Windows may hand to another process
// once it has ended. Held, the number names no one else, so the "still alive"
// readings by number are exact too.
const watches = watchRegistry();
afterEach(() => watches.releaseAll());

/** A process that outlives the test unless killed, held from its spawn. */
async function spawnIdle(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await watches.hold(child.pid!);
  return child;
}

describe('processSnapshotWin', () => {
  it.skipIf(!canReadProcessTable)(
    'reports a creation tick for a process we just started',
    async () => {
      const child = await spawnIdle();
      try {
        const snapshot = await readTableUntilAnswered('the table, with the child just started');
        // Separate the ways this can fail, because they need opposite fixes and
        // the assertion below cannot tell them apart. An EMPTY map means the
        // query never delivered — and `lastSnapshotFailure` says which of
        // timeout, non-zero exit, unreadable output, or a failed spawn it was.
        // A populated map missing this pid would instead be a parsing fault.
        //
        // The reason is quoted rather than described: two rounds on 2026-08-21
        // were spent inferring the cause from "the table was empty", and both
        // inferences were wrong.
        expect(
          snapshot.size,
          `the process table came back EMPTY — reason: ${lastSnapshotFailure ?? 'not reported'}`,
        ).toBeGreaterThan(0);

        const rec = snapshot.get(child.pid!);
        expect(
          rec,
          `the process table has ${snapshot.size} entries but not our pid ${child.pid} ` +
            '— parsing or the query itself is wrong',
        ).toBeDefined();
        // The tick is what makes a recorded pid safe to act on later; without
        // it the sweep has no way to tell a survivor from a recycled number.
        expect(rec!.startedAt, 'no creation tick — identity check impossible').toMatch(/^\d+$/);
        expect(rec!.ppid).toBe(process.pid);
      } finally {
        child.kill();
      }
    },
    WMI_BUDGET_MS + QT,
  );

  it.skipIf(onWindows)('is empty off Windows rather than throwing', async () => {
    expect((await processSnapshotWin()).size).toBe(0);
  });
});

/**
 * A record as `recordServiceTree` writes it: this test process stands in for
 * the service root, and `children` hang from it. The sweep only considers a
 * child a recorded root reaches (#844), so the root has to be on record too.
 */
function recordOf(snapshot: Map<number, ProcessRecord>, ...children: ProcessRecord[]): PidFile {
  const root = snapshot.get(process.pid);
  expect(root, 'the test process is not in the table').toBeDefined();
  return { roots: [root!], children };
}

describe('sweepRecordedChildren', () => {
  it.skipIf(!canReadProcessTable)(
    'kills a recorded process that is still the same process',
    async () => {
      const child = await spawnIdle();
      try {
        const snapshot = await readTableUntilAnswered('the table, with the child just started');
        const rec = snapshot.get(child.pid!);
        expect(rec).toBeDefined();

        // The sweep reads the table itself; with no answer it kills nothing
        // (TABLE_UNREADABLE), so it is asked again then. The reading above
        // answered: a sweep that returns before reading cannot pass for one
        // that got no answer.
        const killed = await untilTableAnswers(
          'the sweep of the recorded worker',
          () => sweepRecordedChildren(recordOf(snapshot, rec!)),
          (k) => k.length === 0,
        );
        expect(killed, 'the surviving worker was not swept').toContain(child.pid);
        await mustDie(watches.of(child.pid!), 'the recorded worker', 'sweepRecordedChildren');
      } finally {
        child.kill();
      }
    },
    WMI_BUDGET_MS + 2 * QT, // the reading, the sweep
  );

  it.skipIf(!canReadProcessTable)(
    'refuses to kill a live process whose pid was recycled',
    async () => {
      // THE case that makes a recorded list dangerous. A pid recorded minutes
      // ago can name something else entirely by the time we act — and killing
      // it means killing a stranger's work, the same failure the ownership
      // guard in `up` exists to prevent, reached from the other direction.
      //
      // Simulated by recording a real, live pid under a creation tick that does
      // not match: same number, different process, which is exactly what
      // recycling looks like from the sweep's side.
      const bystander = await spawnIdle();
      try {
        const snapshot = await readTableUntilAnswered('the table, with the child just started');
        const real = snapshot.get(bystander.pid!);
        expect(real).toBeDefined();

        // One tick earlier: still after this test process (the recorded root),
        // so the record reaches it, and only the identity check can refuse it.
        const stale: ProcessRecord = { ...real!, startedAt: String(BigInt(real!.startedAt) - 1n) };
        expect(BigInt(stale.startedAt) >= BigInt(snapshot.get(process.pid)!.startedAt)).toBe(true);
        const killed = await sweepRecordedChildren(recordOf(snapshot, stale));

        expect(killed, 'a recycled pid was killed').not.toContain(bystander.pid);
        expect(isPidAlive(bystander.pid!), 'the bystander process was killed').toBe(true);
      } finally {
        bystander.kill();
      }
    },
    WMI_BUDGET_MS + QT,
  );

  it('does nothing, and never throws, on an empty record', async () => {
    // A pid file written before this feature existed has no `children` key.
    expect(await sweepRecordedChildren({})).toEqual([]);
    expect(await sweepRecordedChildren(null)).toEqual([]);
  });

  it.skipIf(!canReadProcessTable)(
    'skips pids that already died without touching anything else',
    async () => {
      const child = await spawnIdle();
      const snapshot = await readTableUntilAnswered('the table, with the child just started');
      const rec = snapshot.get(child.pid!);
      expect(rec).toBeDefined();
      child.kill();
      await mustDie(watches.of(child.pid!), 'the recorded worker', 'its kill');

      expect(await sweepRecordedChildren(recordOf(snapshot, rec!))).toEqual([]);
    },
    WMI_BUDGET_MS + QT,
  );

  it.skipIf(!canReadProcessTable)(
    'refuses to kill a live process now running a different executable (issue #100)',
    async () => {
      // The tick catches a recycled pid only when the two generations were
      // created at different instants — which is almost always, and "almost" is
      // not a property to build a kill on. The BINARY is a second, independent
      // proof: a number recorded as our node.exe that now carries something
      // else was reused, whatever the clock says.
      const bystander = await spawnIdle();
      try {
        const snapshot = await readTableUntilAnswered('the table, with the child just started');
        const real = snapshot.get(bystander.pid!);
        expect(real).toBeDefined();

        const killed = await sweepRecordedChildren(
          recordOf(snapshot, { ...real!, name: 'chrome.exe' }),
        );

        expect(killed, 'a pid carrying another executable was killed').not.toContain(bystander.pid);
        expect(isPidAlive(bystander.pid!), 'the bystander process was killed').toBe(true);
      } finally {
        bystander.kill();
      }
    },
    WMI_BUDGET_MS + QT,
  );

  it.skipIf(!canReadProcessTable)(
    'refuses to kill a recorded pid that is now a postgres we cannot claim (issue #100)',
    async () => {
      // A recorded child whose number the OS handed to somebody's Postgres.
      // Every other check passes — the tick is real — and before #100 no
      // ownership question was ever asked on this path. The empty owned-set is
      // the only thing between that cluster and a `taskkill /F`.
      //
      // A real `postgres.exe` cannot be started in a suite without risking
      // somebody's data directory, so the case is built from the recorded side,
      // which `confirmRecordedPid` compares against the live table. The rule
      // itself is exercised from both sides in pid-confirm.test.ts.
      const bystander = await spawnIdle();
      try {
        const snapshot = await readTableUntilAnswered('the table, with the child just started');
        const real = snapshot.get(bystander.pid!);
        expect(real).toBeDefined();

        const killed = await sweepRecordedChildren(
          recordOf(snapshot, { ...real!, name: 'postgres.exe' }),
          new Set<number>(),
        );

        expect(killed).not.toContain(bystander.pid);
        expect(isPidAlive(bystander.pid!)).toBe(true);
      } finally {
        bystander.kill();
      }
    },
    WMI_BUDGET_MS + QT,
  );
});
