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
//
// ## Stopping what was read (`stopConfirmed`)
//
// A process read is stopped only through a hold on it (`watchProcess`), once
// its identity was confirmed while it is held: the hold is opened, then the
// same reader reads it again (table: the row of that number carries the same
// creation tick; environment: it still carries the mark), then it is stopped
// through the hold. A number that now names another process, a reading that
// fails, a hold that cannot be opened: not stopped, with the reason. Each
// process on its own: one failure leaves the others tried. A process already
// gone is nothing to stop.
//
// What the hold guarantees differs by system. On Windows a held number cannot
// be handed to another process, so the confirmation read with the hold open
// names the process the stop reaches. On Unix the hold holds nothing: between
// the confirmation and the signal, a process that ends and whose number is
// reused (after the whole pid range has gone round) would receive it.

import { descendantsOf } from '@nodal-agents/shared/process-tree';
import type { ProcessRecord } from '../lib/processes.ts';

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
  // The floor stands in for the creation tick of the child, which has exited:
  // the one parentage rule (#844) then holds every link to "created no earlier
  // than its parent", so nothing older than the floor is returned or walked
  // through, at any depth.
  return descendantsOf(table, { pid: root, startedAt: floorTicks });
}

/** A process read, with what identifies it for the reader that read it. */
export interface ReadProcess {
  pid: number;
  /** Table: its creation tick. Environment: the mark it carries. */
  identity: string;
}

/** The part of a hold on a process the stop uses (`watchProcess`). */
export interface ProcessHold {
  alive(): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  release(): void;
}

/** What `stopConfirmed` acts on, passed in. */
export interface StopDeps {
  hold: (pid: number) => Promise<ProcessHold>;
  /**
   * The same reader, again, on these numbers: each one's identity now, absent
   * when it names nothing. Called once, only when something is held.
   */
  reread: (pids: number[]) => Promise<Map<number, string>>;
}

/**
 * What became of the processes read. One that ended on its own is in neither
 * list; on Unix only while its number names nothing. A number taken up by
 * another process: before the second reading, it is in `notStopped` ("it now
 * names another process"); after it, it receives the signal and counts as
 * stopped (the limit in the header).
 */
export interface StopResult {
  /** The processes the signal reached. */
  stopped: number[];
  notStopped: Array<{ pid: number; why: string }>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stop each process read, through a hold, once its identity is confirmed (see the header). */
export async function stopConfirmed(
  read: readonly ReadProcess[],
  deps: StopDeps,
): Promise<StopResult> {
  const result: StopResult = { stopped: [], notStopped: [] };
  const held: Array<{ proc: ReadProcess; hold: ProcessHold }> = [];
  for (const proc of read) {
    try {
      held.push({ proc, hold: await deps.hold(proc.pid) });
    } catch (err) {
      result.notStopped.push({ pid: proc.pid, why: `no hold on it: ${messageOf(err)}` });
    }
  }
  try {
    let now: Map<number, string>;
    try {
      now = held.length === 0 ? new Map() : await deps.reread(held.map((h) => h.proc.pid));
    } catch (err) {
      for (const { proc } of held)
        result.notStopped.push({ pid: proc.pid, why: `not read again: ${messageOf(err)}` });
      return result;
    }
    for (const { proc, hold } of held) {
      try {
        if (!hold.alive()) continue; // gone on its own: nothing to stop
        const identity = now.get(proc.pid);
        if (identity !== proc.identity) {
          result.notStopped.push({
            pid: proc.pid,
            why:
              identity === undefined
                ? 'not found when read again'
                : `it now names another process (${identity}, read as ${proc.identity})`,
          });
          continue;
        }
        // `kill` answers false when no signal left: the process ended between
        // `alive()` and the signal, on its own. Nothing was stopped.
        if (hold.kill('SIGKILL')) result.stopped.push(proc.pid);
      } catch (err) {
        result.notStopped.push({ pid: proc.pid, why: messageOf(err) });
      }
    }
    return result;
  } finally {
    for (const { hold } of held) {
      try {
        hold.release();
      } catch {
        // A release that fails leaves a handle open until this process ends;
        // it stops nothing and names nothing, so it does not change the result.
      }
    }
  }
}
