// descendants-started-after.ts — the processes a test's child started, read
// from the Windows process table once that child has exited.
//
// Windows never rewrites a process's parent pid, and it reuses pids. Once a
// child is gone, the table lists as its "children" its own processes AND any
// process whose parent, long dead, carried the same number. Descent by the
// parent's number alone would hand a test a stranger's program to kill.
//
// The bound: only a process created at or after a floor read from the same
// table (a witness the test started just before its child) counts, at every
// level of the descent; an older one is neither returned nor walked through.
// The comparison is on the table's own clock (the creation ticks WMI gives),
// never on a conversion of this process's clock.
//
// What remains: a program created after the floor, under a process that took
// up the number of the test's child (or of one of its descendants) after it
// ended, is still read as a descendant.

import { walkDescendants, type ProcessRecord } from '../lib/processes.ts';

/**
 * The descendants of `root` in `table` created at or after `floorTicks` (a
 * creation tick read from the same table), whatever `root` is now.
 */
export function descendantsStartedAfter(
  table: Map<number, ProcessRecord>,
  root: number,
  floorTicks: string,
): ProcessRecord[] {
  const floor = BigInt(floorTicks);
  const recent = new Map<number, ProcessRecord>();
  for (const [pid, rec] of table) if (BigInt(rec.startedAt) >= floor) recent.set(pid, rec);
  return walkDescendants(recent, root);
}
