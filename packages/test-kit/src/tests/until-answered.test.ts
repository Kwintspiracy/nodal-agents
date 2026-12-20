// until-answered.test.ts — asked again only while unanswered; any other
// answer at once; a budget spent says what was never answered, and starts no
// question; one already started is returned when it answers (#1330).

import { describe, expect, it } from 'vitest';
import { untilAnswered } from '../until-answered';

const isNull = (v: string | null): boolean => v === null;

/**
 * Wide enough that the first check, a few statements after the deadline is
 * computed, always comes before it.
 */
const BUDGET_MS = 500;

/** A question that answers `answer` only once `budgetMs` has passed since it started. */
function pastTheBudget(budgetMs: number, answer: string | null): () => Promise<string | null> {
  return async () => {
    // Started after the budget was computed: once this much has passed, so
    // has the budget.
    const startedAt = Date.now();
    while (Date.now() < startedAt + budgetMs) await new Promise((r) => setTimeout(r, 5));
    return answer;
  };
}

describe('untilAnswered', () => {
  it('asks again while the answer is "unanswered", and returns the first real answer', async () => {
    const answers = [null, null, 'win32:1'];
    let asked = 0;
    const got = await untilAnswered('a mark', () => answers[asked++] ?? null, isNull, 60_000);
    expect(got).toBe('win32:1');
    expect(asked).toBe(3);
  });

  it('returns any other answer at once, a wrong one included: the case compares it', async () => {
    let asked = 0;
    const got = await untilAnswered(
      'a mark',
      async () => {
        asked++;
        return 'win32:not-the-one';
      },
      isNull,
      60_000,
    );
    expect(got).toBe('win32:not-the-one');
    expect(asked).toBe(1);
  });

  it('a budget spent with no answer throws, naming what was asked; none left: nothing is asked', async () => {
    let asked = 0;
    const err = await untilAnswered(
      'the mark of pid 42',
      () => {
        asked++;
        return null;
      },
      isNull,
      0,
    ).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe('the mark of pid 42: no answer after 0 tries within 0 ms');
    expect(asked).toBe(0);
  });

  it('a question started within the budget is returned when it answers, even past the budget', async () => {
    let asked = 0;
    const late = pastTheBudget(BUDGET_MS, 'win32:late');
    const got = await untilAnswered(
      'a mark',
      () => {
        asked++;
        return late();
      },
      isNull,
      BUDGET_MS,
    );
    expect(got).toBe('win32:late');
    expect(asked).toBe(1);
  });

  it('past the budget no new question starts: one in flight at most', async () => {
    let asked = 0;
    const late = pastTheBudget(BUDGET_MS, null);
    const err = await untilAnswered(
      'a mark',
      () => {
        asked++;
        return late();
      },
      isNull,
      BUDGET_MS,
    ).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(`a mark: no answer after 1 tries within ${String(BUDGET_MS)} ms`);
    expect(asked).toBe(1);
  });
});
