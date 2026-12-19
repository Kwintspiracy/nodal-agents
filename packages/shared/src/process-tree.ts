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
// THE RULE. The parent of a process is whoever held its parent number AT THE
// MOMENT IT WAS CREATED. A process (a pid and its creation date) held that
// number from its own creation until the creation of the next holder, if the
// table shows one; so its children are the rows that name that number and were
// created inside that span:
//
//     created no earlier than the process, and, when the table's current
//     holder of the number is ANOTHER process (another creation date),
//     created strictly before that holder.
//
// Everything else follows from that one span, without a case of its own:
//   - a row older than the process it names is outside the span on its near
//     side: it was created by an earlier holder (the csrss case above);
//   - a process still in the table is its own current holder: the span has no
//     far side;
//   - a process that has exited (no row) is walked from the date the caller
//     holds for it, and the span has no far side either;
//   - a process whose number now belongs to another process: only the rows
//     created between the two dates are its children; a row created at the
//     same instant as the new holder is the new holder's.
// Equal instants on the near side pass: a parent and the child it creates can
// carry the same clock reading. A missing date anywhere the span needs one is
// a no: an unchecked link is exactly how a reused number adopts a stranger.
//
// What no reading sees, said rather than implied: a holder that came and went
// BETWEEN the process and the current holder leaves no row, and a child it
// created reads as a child of the process.
//
// Known exclusions on a real Windows machine: `Secure System` and `Registry`
// name System (pid 4) as their parent and carry creation dates a few seconds
// EARLIER than System's (measured 2026-12-20). The rule leaves them out of
// System's descendants; every walk here starts from a process Nodal started
// or claims, never from System.
//
// Dates are compared as integers, whatever their unit, as long as every date
// of one walk comes from the same clock: Windows creation ticks (100 ns since
// year 1, eighteen digits, past what a JavaScript number holds exactly) or
// milliseconds since the epoch. They are read as BigInt for that reason.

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

/** A process as a walk starts from it: a pid and its creation date. */
export type WalkRoot = Pick<ProcessLink, 'pid' | 'startedAt'>;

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
 * Whether `child` was created by `parent`, read in `table`: the rule above, in
 * one place. `child` names `parent`'s pid and was created inside the span
 * `parent` held that number: from `parent`'s creation, until the creation of
 * the table's current holder of the number when that holder is another
 * process.
 */
export function createdBy(
  parent: WalkRoot,
  child: ProcessLink,
  table: ReadonlyMap<number, ProcessLink>,
): boolean {
  if (child.ppid !== parent.pid || child.pid === parent.pid) return false;
  const from = creationInstant(parent.startedAt);
  const born = creationInstant(child.startedAt);
  if (from === undefined || born === undefined) return false;
  const holder = table.get(parent.pid);
  // No current holder, or the current holder IS the parent (same pid, same
  // creation date): the span is still open. Another holder closes it at its
  // own creation; one whose date cannot be read closes it at an unknown
  // instant, so nothing can be shown to fall inside.
  const until = holder === undefined ? undefined : creationInstant(holder.startedAt);
  if (holder !== undefined && until === undefined) return false;
  const open = until === undefined || until === from;
  return from <= born && (open || born < until);
}

/**
 * Every descendant of `root` in `table`, at any depth, `root` excluded, each
 * link held to `createdBy`. Breadth first, each pid at most once, so a table
 * whose parent pids form a loop ends.
 *
 * `root` is either a pid, and then its date is the table's own row for it
 * (no row, no date, no descendants), or a process the caller identified: a
 * pid with the date read for it on the same clock. That process may have
 * exited, or its number may belong to another process now; the rule says
 * which rows are still its children.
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
        if (seen.has(child.pid) || !createdBy(parent, child, table)) continue;
        seen.add(child.pid);
        out.push(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}
