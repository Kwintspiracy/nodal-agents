// until-answered.ts — a question to the real system, asked again until it is
// answered, within the budget of the case that needs the answer (#1330).
//
// Some answers of the product are "the system did not answer in time", by
// design: a birth mark read on Windows is one PowerShell bounded at
// PROBE_TIMEOUT_MS, and a reading that does not answer gives `null` (a lock
// then says LOCK_UNCONFIRMED). On a loaded runner the first reading can be
// that one. A case that needs ONE answer to compare it asks again within its
// own budget; it never asserts that the first reading answers within the
// product's bound.
//
// Only the "unanswered" outcome is asked again. Any other answer, a wrong one
// included, is returned at once, for the case to compare: the retry cannot
// hide a wrong mark. When the budget runs out the case fails, naming what was
// never answered (invariant #4).
//
// The budget bounds the questions STARTED: none starts once it is spent. A
// question already started is returned when it answers, even past the budget;
// the case's own timeout bounds it. So past its budget a case has at most ONE
// question in flight, and its timeout can be written as an addition: the
// budget, plus its longest question, plus what it does outside the questions.

/**
 * `ask` until `unanswered(answer)` is false; that answer is returned. A
 * question starts only while `budgetMs` is not spent (none at all when it is 0
 * or less); once it is, throws, naming `what`.
 */
export async function untilAnswered<T>(
  what: string,
  ask: () => T | Promise<T>,
  unanswered: (answer: T) => boolean,
  budgetMs: number,
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  for (let tries = 0; ; tries++) {
    if (Date.now() >= deadline) {
      throw new Error(
        `${what}: no answer after ${String(tries)} tries within ${String(budgetMs)} ms`,
      );
    }
    const answer = await ask();
    if (!unanswered(answer)) return answer;
    // One turn of the event loop between two questions: an `ask` that answers
    // at once must not starve the timers (the case's own timeout included).
    await new Promise<void>((r) => setImmediate(r));
  }
}
