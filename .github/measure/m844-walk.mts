// m844-walk.mts — MEASUREMENT BRANCH ONLY (measure/844-parent-rule, #844).
// Reads the process table once through the product's own reader
// (`processSnapshotWin`) and walks it from <root> twice:
//   - by the product's walk (`walkDescendants`, parent pid alone);
//   - by the candidate rule of #844: B descends from A only if B's parent pid
//     is A's AND B did not start before A; a missing date on either side is no
//     descent (the rule of `isPlausibleParent`, orphans.ts).
// Prints whether <oldChild> is in each, the rows of <root>, <oldChild> and
// <deadParent>, and every member. Never throws, always exits 0.
//
// Run from apps/cli: node --import tsx ../../.github/measure/m844-walk.mts <root> <oldChild> <deadParent>

import { processSnapshotWin, walkDescendants } from '../../apps/cli/src/lib/processes.ts';
import type { ProcessRecord } from '../../apps/cli/src/lib/processes.ts';

const [root, oldChild, deadParent] = process.argv.slice(2).map((s) => Number.parseInt(s, 10));

function ticks(s: string | undefined): bigint | null {
  if (s === undefined || !/^\d+$/.test(s)) return null;
  return BigInt(s);
}

/** The candidate rule: same parent pid, and not started before the parent. */
function descendsDirectly(parent: ProcessRecord, child: ProcessRecord): boolean {
  if (child.ppid !== parent.pid) return false;
  const p = ticks(parent.startedAt);
  const c = ticks(child.startedAt);
  if (p === null || c === null) return false;
  return p <= c;
}

function walkWithRule(table: Map<number, ProcessRecord>, from: number): ProcessRecord[] {
  const out: ProcessRecord[] = [];
  const start = table.get(from);
  if (!start) return out;
  const seen = new Set<number>([from]);
  let frontier: ProcessRecord[] = [start];
  while (frontier.length > 0) {
    const next: ProcessRecord[] = [];
    for (const parent of frontier) {
      for (const rec of table.values()) {
        if (seen.has(rec.pid) || !descendsDirectly(parent, rec)) continue;
        seen.add(rec.pid);
        out.push(rec);
        next.push(rec);
      }
    }
    frontier = next;
  }
  return out;
}

const row = (r: ProcessRecord | undefined, pid: number): string =>
  r ? `${r.pid}|${r.ppid}|${r.startedAt}|${r.name ?? ''}` : `${pid}|absent`;
const list = (rs: ProcessRecord[]): string =>
  `[${rs.map((r) => `${r.pid} ${r.name ?? ''}`).join(', ')}]`;

try {
  const table = await processSnapshotWin();
  if (table.size === 0) {
    console.log('WALK table=empty (the product reader answered nothing)');
  } else {
    const byPpid = walkDescendants(table, root!);
    const byRule = walkWithRule(table, root!);
    const has = (rs: ProcessRecord[]): string =>
      rs.some((r) => r.pid === oldChild) ? 'yes' : 'no';
    console.log(
      `WALK table=${table.size} by-ppid-has-old-child=${has(byPpid)} with-rule-has-old-child=${has(byRule)} ` +
        `by-ppid-count=${byPpid.length} with-rule-count=${byRule.length}`,
    );
    console.log(
      `WALK rows root=${row(table.get(root!), root!)} old-child=${row(table.get(oldChild!), oldChild!)} dead-parent-number-now=${row(table.get(deadParent!), deadParent!)}`,
    );
    console.log(`WALK by-ppid members=${list(byPpid)}`);
    console.log(`WALK with-rule members=${list(byRule)}`);
  }
} catch (err) {
  console.log(`WALK failed: ${err instanceof Error ? err.message : String(err)}`);
}
process.exit(0);
