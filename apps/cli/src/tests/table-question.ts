// table-question.ts — the Windows process table read by a test, asked again
// while the system does not answer (#1330).
//
// `processSnapshotWin` reads the table through two PowerShell queries, each
// bounded at 20 s (`SNAPSHOT_BUDGET_MS`, processes.ts:112). When neither
// answers in time it gives an EMPTY table and records why in
// `lastSnapshotFailure`: one "<query>: timed out after <n>ms" per query. On a
// loaded runner the first reading of a case can be that one. A case that needs
// ONE table to compare asks again, through `untilAnswered`, within its own
// budget.
//
// Only that outcome is asked again: an empty table whose every query ran out
// of its delay. Any other answer, a table with rows, or an empty one for any
// other reason (a query that exited non-zero, output with no usable row, a
// spawn that failed), is returned at once, for the case to compare. A reading
// changes nothing on the machine, so asking again has no side effect.

import { untilAnswered } from '@nodal-agents/test-kit';
import { lastSnapshotFailure, processSnapshotWin, type ProcessRecord } from '../lib/processes.ts';

/**
 * The budget of the questions of ONE `readTableUntilAnswered`, part of the
 * timeout of every case that calls it. A reading that gets no answer lasts
 * both queries' delays, 2 x 20 s (processes.ts:112): 60 s leaves room for a
 * second question after a first one that got no answer.
 */
export const TABLE_QUESTIONS_BUDGET_MS = 60_000;

/** One query that ran out of its delay, as `readProcessTableWin` says it. */
const TIMED_OUT = /^[^|]+: timed out after \d+ms$/;

/**
 * True when the last reading got no answer: its reason (`lastSnapshotFailure`,
 * read right after it) says that every query ran out of its delay, and nothing
 * else. Null (the reading answered) and any other reason are false.
 */
export function everyQueryTimedOut(reason: string | null): boolean {
  if (reason === null) return false;
  return reason.split(' | ').every((attempt) => TIMED_OUT.test(attempt));
}

/** Where the answers come from: the real table, or simulated ones in a test. */
export interface TableSource {
  /** Why the last reading of the table gave nothing, read right after it. */
  reason: () => string | null;
}

const REAL_SOURCE: TableSource = { reason: () => lastSnapshotFailure };

/**
 * `ask`, whose answer rests on ONE reading of the table, asked again while
 * that reading got no answer: `empty(answer)` and the reading's reason says
 * every query ran out of its delay. Any other answer is returned at once. A
 * spent budget throws, naming `what` and the last reason the table gave.
 *
 * The reason is the product's one record of the last reading, so `ask` must
 * read the table on every path that can give an empty answer. A case that
 * calls a product function returning early without reading must have read the
 * table just before, through this helper (its reason is then null).
 */
export async function untilTableAnswers<T>(
  what: string,
  ask: () => Promise<T>,
  empty: (answer: T) => boolean,
  budgetMs: number = TABLE_QUESTIONS_BUDGET_MS,
  source: TableSource = REAL_SOURCE,
): Promise<T> {
  let reason: string | null = null;
  try {
    return await untilAnswered(
      what,
      async () => {
        const answer = await ask();
        reason = source.reason();
        return answer;
      },
      (answer) => empty(answer) && everyQueryTimedOut(reason),
      budgetMs,
    );
  } catch (err) {
    const said = err instanceof Error ? err.message : String(err);
    throw new Error(`${said}; the table said: ${reason ?? 'nothing'}`);
  }
}

/** The process table, asked again while it does not answer, within `budgetMs`. */
export function readTableUntilAnswered(
  what: string,
  budgetMs: number = TABLE_QUESTIONS_BUDGET_MS,
): Promise<Map<number, ProcessRecord>> {
  return untilTableAnswers(
    what,
    () => processSnapshotWin(),
    (table) => table.size === 0,
    budgetMs,
  );
}
