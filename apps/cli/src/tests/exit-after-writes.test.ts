// The process exits once standard output and standard error have taken their
// last lines, or at a short bound (`exitAfterWrites`). Fake streams and fake
// timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT_WRITE_BOUND_MS, exitAfterWrites } from '../lib/exit-after-writes.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A stream whose write callbacks run when the test says. */
function stream() {
  const pending: (() => void)[] = [];
  return {
    pending,
    write(_chunk: string, cb: () => void): boolean {
      pending.push(cb);
      return true;
    },
  };
}

describe('exitAfterWrites', () => {
  it('exits after both streams called back, not before', async () => {
    const out = stream();
    const err = stream();
    const exits: number[] = [];
    void exitAfterWrites(0, { streams: [out, err], exit: (code) => exits.push(code) });
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([]);
    out.pending.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([]);
    err.pending.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([0]);
    // Once.
    await vi.advanceTimersByTimeAsync(EXIT_WRITE_BOUND_MS * 2);
    expect(exits).toEqual([0]);
  });

  it('a stream that never calls back: exit at the bound, not before', async () => {
    const out = stream();
    const err = stream();
    const exits: number[] = [];
    void exitAfterWrites(3, { streams: [out, err], exit: (code) => exits.push(code) });
    out.pending.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(EXIT_WRITE_BOUND_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([3]);
  });
});
