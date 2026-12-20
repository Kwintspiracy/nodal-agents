// until-answered.test.ts — asked again only while unanswered; any other
// answer at once; a budget spent says what was never answered, and starts no
// question; one already started is returned when it answers (#1330).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { untilAnswered } from '../until-answered';

const isNull = (v: string | null): boolean => v === null;

const BUDGET_MS = 1_000;

/**
 * A question that answers `answer` once the budget is spent. The clock is the
 * test's: only `Date` is fake, standing still until the question moves it past
 * the budget; nothing waits for real time, and `setImmediate` stays real.
 */
function pastTheBudget(answer: string | null): () => Promise<string | null> {
  return async () => {
    vi.setSystemTime(Date.now() + BUDGET_MS);
    return answer;
  };
}

describe('untilAnswered', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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
    vi.useFakeTimers({ toFake: ['Date'] });
    let asked = 0;
    const late = pastTheBudget('win32:late');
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
    vi.useFakeTimers({ toFake: ['Date'] });
    let asked = 0;
    const late = pastTheBudget(null);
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
