// until-answered.test.ts — asked again only while unanswered; any other
// answer at once; a budget spent says what was never answered (#1330).

import { describe, expect, it } from 'vitest';
import { untilAnswered } from '../until-answered';

const isNull = (v: string | null): boolean => v === null;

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

  it('a budget spent with no answer throws, naming what was asked', async () => {
    const err = await untilAnswered('the mark of pid 42', () => null, isNull, 0).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe('the mark of pid 42: no answer after 1 tries within 0 ms');
  });
});
