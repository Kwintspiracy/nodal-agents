// processes-left.ts — how a test reads the processes a child of its own left
// behind, once that child has exited.
//
// Two readers, chosen by what this machine measurably offers
// (`chooseProcessReader`):
//   - `environ`: every process's environment (/proc/<pid>/environ), matched
//     on a mark the child passed down (its install folder);
//   - `table`: the process table (the Windows one, `processSnapshotWin`, the
//     only table reader there is), by descent from the child's pid.
// A machine that offers neither has no reader: the test says so in its title
// and asserts everything else, never a red because the machine cannot show
// its processes.
//
// ## The table reader, and the numbers Windows reuses
//
// Windows never rewrites a process's parent pid, and it reuses pids. Once a
// child is gone, the table lists as its "children" its own processes AND any
// process whose parent, long dead, carried the same number. Descent by the
// parent's number alone would hand a test a stranger's program to stop.
//
// The bound (`descendantsStartedAfter`): only a process created at or after a
// floor read from the same table (a witness the test started just before its
// child) counts, at every level of the descent; an older one is neither
// returned nor walked through. The comparison is on the table's own clock (the
// creation ticks WMI gives), never on a conversion of this process's clock.
//
// What remains: a program created after the floor, under a process that took
// up the number of the test's child (or of one of its descendants) after it
// ended, is still read as a descendant.

import { walkDescendants, type ProcessRecord } from '../lib/processes.ts';

/** How the processes a child left are read on this machine. */
export type ProcessReader =
  | { kind: 'environ' }
  | { kind: 'table' }
  | { kind: 'none'; reason: string };

/** What this machine was measured to offer. */
export interface ProcessReadingCapabilities {
  /** `/proc/self/environ` exists: every process's environment can be read. */
  procEnviron: boolean;
  /** The process table answered (`process-table-available.ts`). */
  processTable: { available: boolean; reason: string };
}

/** The reader this machine offers, the environment first; none, with why. */
export function chooseProcessReader(caps: ProcessReadingCapabilities): ProcessReader {
  if (caps.procEnviron) return { kind: 'environ' };
  if (caps.processTable.available) return { kind: 'table' };
  return {
    kind: 'none',
    reason: `this machine offers no /proc environment to read, and no process table: ${caps.processTable.reason}`,
  };
}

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
