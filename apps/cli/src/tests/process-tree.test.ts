// process-tree.test.ts — the descendant snapshot behind a clean shutdown.
//
// Why it exists: `taskkill /T` walks the process tree at the moment it runs,
// which is not always enough. `next dev` spawns Turbopack workers, and a worker
// whose parent is already gone is no longer in any tree taskkill can see. It
// survives, keeps :3000 held, and the next `up` reports it as an orphan —
// reproduced on 2026-08-21 by interrupting `up` during the health wait.
//
// The fix snapshots descendants BEFORE killing. These tests pin that snapshot,
// walked by the one parentage rule (`@nodal-agents/shared/process-tree`, #844),
// against real processes: no mocks, since the whole point is what the OS
// actually reports, creation ticks included. The rule itself is proved on
// synthetic tables in packages/shared; what this file adds is that a REAL tree,
// read from a real table, still passes it at every depth.

import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { descendantsOf } from '@nodal-agents/shared/process-tree';

import { processTable } from './process-table-available.ts';
import { TABLE_QUESTIONS_BUDGET_MS, readTableUntilAnswered } from './table-question.ts';

const onWindows = process.platform === 'win32';
// Needs BOTH: the right OS, and an OS that will actually answer. See
// process-table-available.ts — GitHub's Windows runner will not.
const canReadProcessTable = onWindows && processTable.available;

// Every case here pays a PowerShell start-up plus a WMI enumeration. That is
// ~0.5s on a warm developer machine and over 5s on a cold CI runner, which is
// how the first version of this file went red on Windows CI while passing
// locally. The budgets below are sized for the cold runner, not for the machine
// they were written on.
const WMI_BUDGET_MS = 60_000;

// Each reading goes through readTableUntilAnswered (#1330): asked again while
// the table does not answer, within QT = TABLE_QUESTIONS_BUDGET_MS (60 s,
// pinned in table-question.test.ts). A case that reads once has what it had,
// plus QT.
const QT = TABLE_QUESTIONS_BUDGET_MS;

/** Wait until `check()` is true, or give up. Avoids a fixed sleep. */
async function until(check: () => boolean | Promise<boolean>, budgetMs = 8000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/** The descendant pids of `root` in a fresh reading of the real table, once it answers. */
async function descendantPidsNow(root: number): Promise<number[]> {
  const table = await readTableUntilAnswered(`the table, for the descendants of ${String(root)}`);
  return descendantsOf(table, root).map((row) => row.pid);
}

describe('the descendants of a real process, read from the real table @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!canReadProcessTable)(
    'returns [] for a PID that has no children',
    async () => {
      // The test runner itself may have children, so use a PID that cannot:
      // one that does not exist at all.
      expect(await descendantPidsNow(2_147_483_646)).toEqual([]);
    },
    WMI_BUDGET_MS + QT,
  );

  it.skipIf(!canReadProcessTable)(
    'finds a grandchild that a dying parent would strand',
    async () => {
      // node → node → node. The middle one stands in for the .CMD launcher
      // `spawnWeb` goes through; the deepest one stands in for the Turbopack
      // worker that holds :3000 and survives its parent.
      //
      // Deliberately NOT `cmd.exe /c node -e "…"`: the quotes are re-parsed by
      // cmd and the child dies instantly, which makes the test pass or fail for
      // reasons that have nothing to do with the tree walk (learned by
      // measuring — the first version of this test found nothing because the
      // process it was looking for had never started).
      const grandchild =
        'require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"ignore"});setTimeout(()=>{},60000)';
      let child: ChildProcess | null = null;
      try {
        child = spawn(process.execPath, ['-e', grandchild], {
          stdio: 'ignore',
          windowsHide: true,
        });
        const rootPid = child.pid;
        expect(rootPid, 'spawn returned no pid').toBeDefined();

        // Two levels deep, so wait for 2 — that is the case taskkill can miss.
        // Each probe costs a full WMI call, so the budget has to hold several
        // of them on a slow machine — 8s used to allow barely one.
        const found = await until(
          async () => (await descendantPidsNow(rootPid!)).length >= 2,
          40_000,
        );
        expect(found, 'the grandchild was never reported').toBe(true);

        const descendants = await descendantPidsNow(rootPid!);
        expect(descendants.length).toBeGreaterThanOrEqual(2);
        // Never reports the root itself: the caller kills that one directly.
        expect(descendants).not.toContain(rootPid);
      } finally {
        child?.kill();
      }
    },
    // One reading through the helper takes at most QT plus one reading with
    // no answer (2 x 20 s): 100 s. `until` starts none past its 40 s, so it
    // ends by 140 s; then the second reading, 100 s; then 10 s for the rest.
    40_000 + 2 * (QT + 40_000) + 10_000,
  );

  it.skipIf(!canReadProcessTable)(
    'never returns the root, even when it has children',
    async () => {
      const descendants = await descendantPidsNow(process.pid);
      expect(descendants).not.toContain(process.pid);
    },
    WMI_BUDGET_MS + QT,
  );
});
