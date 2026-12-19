// process-tree.ts — who descends from whom, in a process table read at one
// instant. One rule for every walk in the repository (#844).
//
// A table gives, for each process, its pid and the pid of the process that
// created it. On Windows that parent pid is written once, at creation, and
// never updated: when the parent exits, the child keeps naming a number that
// is free, and Windows hands a freed number to the next process that asks,
// within seconds. A walk that follows parent pids alone therefore adopts
// strangers: measured on a GitHub Windows runner (run 50516263067), a walk
// from a service pid returned csrss, winlogon, fontdrvhost and dwm, whose
// creator (an smss instance) had exited long before and whose number the
// service had been given.
//
// The rule: B descends from A when B names A's pid as its parent AND B was
// created no earlier than A. A process cannot be created by one that did not
// exist yet, so a "parent" younger than its "child" is a later holder of the
// number, not the parent. Equal instants pass: a parent and the child it
// creates can carry the same clock reading. A missing date on either side is
// a no: an unchecked link is exactly how a reused number adopts a stranger.
//
// What the rule does not see, said rather than implied: a number held, freed
// and reused by a process that came and went BETWEEN two readings leaves no
// row, and a child it created reads as the child of whichever holder the table
// shows. No single reading can see a process that is no longer in it.
//
// Known exclusions on a real Windows machine: `Secure System` and `Registry`
// name System (pid 4) as their parent and carry creation dates a few seconds
// EARLIER than System's (measured 2026-12-20). The rule leaves them out of
// System's descendants; every walk here starts from a process Nodal started
// or claims, never from System.
//
// Dates are compared as integers, whatever their unit, as long as both sides
// of a comparison come from the same table: Windows creation ticks (100 ns
// since year 1, eighteen digits, past what a JavaScript number holds exactly)
// or milliseconds since the epoch. They are read as BigInt for that reason.

/** One row of a process table, as far as parentage is concerned. */
export interface ProcessLink {
  readonly pid: number;
  /** The pid this process names as its creator. */
  readonly ppid: number;
  /**
   * When the process was created, as an integer in the table's own unit: a
   * string of digits (Windows ticks), a safe integer, or a BigInt. Absent,
   * empty, zero or unreadable means "no date", which never proves a descent.
   */
  readonly startedAt?: string | number | bigint;
}

/** The creation instant of a row, or undefined when the row carries none it can prove. */
export function creationInstant(startedAt: ProcessLink['startedAt']): bigint | undefined {
  if (typeof startedAt === 'bigint') return startedAt > 0n ? startedAt : undefined;
  if (typeof startedAt === 'number') {
    return Number.isSafeInteger(startedAt) && startedAt > 0 ? BigInt(startedAt) : undefined;
  }
  if (typeof startedAt === 'string' && /^\d+$/.test(startedAt)) {
    const instant = BigInt(startedAt);
    return instant > 0n ? instant : undefined;
  }
  return undefined;
}

/**
 * Whether `child` was created by `parent`: it names `parent`'s pid, and it was
 * created no earlier than `parent`. A missing date on either side is a no.
 */
export function descends(
  parent: Pick<ProcessLink, 'pid' | 'startedAt'>,
  child: ProcessLink,
): boolean {
  if (child.ppid !== parent.pid || child.pid === parent.pid) return false;
  const parentAt = creationInstant(parent.startedAt);
  const childAt = creationInstant(child.startedAt);
  if (parentAt === undefined || childAt === undefined) return false;
  return parentAt <= childAt;
}

/** Where a walk starts: a pid and its creation date. */
export type WalkRoot = Pick<ProcessLink, 'pid' | 'startedAt'>;

/**
 * Every descendant of `root` in `table`, at any depth, `root` excluded, each
 * link held to `descends`. Breadth first, each pid at most once, so a table
 * whose parent pids form a loop ends.
 *
 * `root` is either a pid, and then its date is the table's own row for it
 * (no row, no date, no descendants), or a pid WITH a date the caller already
 * holds for it, read from the same clock as the table: the root may have
 * exited, and its children still name it.
 */
export function descendantsOf<T extends ProcessLink>(
  table: ReadonlyMap<number, T>,
  root: number | WalkRoot,
): T[] {
  const rootRow: WalkRoot | undefined = typeof root === 'number' ? table.get(root) : root;
  if (rootRow === undefined) return [];

  const named = new Map<number, T[]>();
  for (const row of table.values()) {
    const list = named.get(row.ppid);
    if (list) list.push(row);
    else named.set(row.ppid, [row]);
  }

  const out: T[] = [];
  const seen = new Set<number>([rootRow.pid]);
  let frontier: WalkRoot[] = [rootRow];
  while (frontier.length > 0) {
    const next: WalkRoot[] = [];
    for (const parent of frontier) {
      for (const child of named.get(parent.pid) ?? []) {
        if (seen.has(child.pid) || !descends(parent, child)) continue;
        seen.add(child.pid);
        out.push(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}
