// table-question.test.ts — the process table asked again while it does not
// answer, and only then (#1330). Simulated answers, plus one real reading cut
// by its delay, which pins the reason the product gives for "no answer".

import { afterEach, describe, expect, it, vi } from 'vitest';
import { lastSnapshotFailure, processSnapshotWin } from '../lib/processes.ts';
import {
  TABLE_QUESTIONS_BUDGET_MS,
  everyQueryTimedOut,
  untilTableAnswers,
  type TableSource,
} from './table-question.ts';

const TIMED_OUT =
  'Get-CimInstance: timed out after 20000ms | Get-WmiObject: timed out after 20000ms';
const EXITED = 'Get-CimInstance: timed out after 20000ms | Get-WmiObject: exited 1 (Access denied)';
const NO_ROWS =
  'Get-CimInstance: exited 0 but produced no usable rows | Get-WmiObject: exited 0 but produced no usable rows';

/** A source that gives these (answer, reason) pairs in turn, and keeps what it gave. */
function answers<T>(...given: Array<[T, string | null]>) {
  const asked: T[] = [];
  let reason: string | null = null;
  const source: TableSource = { reason: () => reason };
  const ask = async (): Promise<T> => {
    const [answer, why] = given[Math.min(asked.length, given.length - 1)]!;
    asked.push(answer);
    reason = why;
    return answer;
  };
  return { asked, source, ask };
}

const EMPTY: number[] = [];
const ROWS = [4242];
const isEmpty = (a: number[]): boolean => a.length === 0;

describe('the process table, asked again while it does not answer (#1330) @cap:installer-et-demarrer/moteur', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('QT is 60 s: the files that read the table write their timeouts with it, as numbers', () => {
    expect(TABLE_QUESTIONS_BUDGET_MS).toBe(60_000);
  });

  it('"no answer" is every query out of its delay, and nothing else', () => {
    expect(everyQueryTimedOut(TIMED_OUT)).toBe(true);
    expect(everyQueryTimedOut('Get-CimInstance: timed out after 6000ms')).toBe(true);
    expect(everyQueryTimedOut(null)).toBe(false);
    expect(everyQueryTimedOut(EXITED)).toBe(false);
    expect(everyQueryTimedOut(NO_ROWS)).toBe(false);
    expect(everyQueryTimedOut('Get-CimInstance: spawn failed (ENOENT)')).toBe(false);
  });

  it('no answer twice, then rows: the rows are returned', async () => {
    const a = answers<number[]>([EMPTY, TIMED_OUT], [EMPTY, TIMED_OUT], [ROWS, null]);
    expect(await untilTableAnswers('the table', a.ask, isEmpty, 60_000, a.source)).toEqual(ROWS);
    expect(a.asked).toEqual([EMPTY, EMPTY, ROWS]);
  });

  it('any other answer is returned at once, one question: empty for another reason, rows', async () => {
    for (const reason of [EXITED, NO_ROWS, null]) {
      const a = answers<number[]>([EMPTY, reason], [ROWS, null]);
      expect(await untilTableAnswers('the table', a.ask, isEmpty, 60_000, a.source)).toEqual(EMPTY);
      expect(a.asked).toEqual([EMPTY]);
    }
    // Rows are an answer, whatever an earlier reading left as its reason.
    const a = answers<number[]>([ROWS, TIMED_OUT], [EMPTY, null]);
    expect(await untilTableAnswers('the table', a.ask, isEmpty, 60_000, a.source)).toEqual(ROWS);
    expect(a.asked).toEqual([ROWS]);
  });

  it('a budget spent with no answer throws, naming the question and what the table said', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = answers<number[]>([EMPTY, TIMED_OUT]);
    const ask = async (): Promise<number[]> => {
      const answer = await a.ask();
      vi.setSystemTime(Date.now() + 1_000);
      return answer;
    };
    await expect(untilTableAnswers('the sweep', ask, isEmpty, 1_000, a.source)).rejects.toThrow(
      `the sweep: no answer after 1 tries within 1000 ms; the table said: ${TIMED_OUT}`,
    );
    expect(a.asked).toEqual([EMPTY]);
  });

  it.skipIf(process.platform !== 'win32')(
    'a real reading cut by its delay gives what is read as no answer',
    async () => {
      // 1 ms: no PowerShell starts that fast, so both queries run out of it.
      const table = await processSnapshotWin(1);
      expect({ size: table.size, noAnswer: everyQueryTimedOut(lastSnapshotFailure) }).toEqual({
        size: 0,
        noAnswer: true,
      });
    },
    30_000,
  );
});
