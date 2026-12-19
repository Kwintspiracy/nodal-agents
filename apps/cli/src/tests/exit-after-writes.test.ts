// The process exits once standard output and standard error have taken their
// last lines, or at a short bound (`exitAfterWrites`). Fake streams and fake
// timers.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT_WRITE_BOUND_MS, exitAfterWrites, writeTolerant } from '../lib/exit-after-writes.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A stream whose write callbacks run when the test says. */
function stream() {
  const pending: (() => void)[] = [];
  return Object.assign(new EventEmitter(), {
    pending,
    write(_chunk: string, cb: () => void): boolean {
      pending.push(cb);
      return true;
    },
  });
}

/**
 * A stream whose reader is gone, as a pipe after its reader closed: a write
 * calls back with the error and emits 'error', which throws with no listener,
 * as Node's own streams do.
 */
function deadStream() {
  const written: string[] = [];
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    written,
    write(chunk: string, cb: (err?: Error) => void): boolean {
      written.push(chunk);
      const err = Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' });
      process.nextTick(() => {
        cb(err);
        emitter.emit('error', err);
      });
      return false;
    },
  });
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

  it('a stream whose reader is gone: nothing throws, the exit comes once, with the code asked', async () => {
    const out = deadStream();
    const err = deadStream();
    const exits: number[] = [];
    const thrown: unknown[] = [];
    const onUncaught = (e: unknown) => thrown.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      void exitAfterWrites(0, { streams: [out, err], exit: (code) => exits.push(code) });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => process.nextTick(r));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(thrown).toEqual([]);
    expect(exits).toEqual([0]);
  });

  it('a report line written to a stream whose reader is gone: nothing throws, the exit still comes', async () => {
    const err = deadStream();
    const out = stream();
    const exits: number[] = [];
    const thrown: unknown[] = [];
    const onUncaught = (e: unknown) => thrown.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      expect(() => writeTolerant(err, 'DATABASE_LEFT_RUNNING …\n')).not.toThrow();
      // The 'error' emitted after the write is absorbed too.
      await new Promise((r) => process.nextTick(r));
      await new Promise((r) => process.nextTick(r));
      void exitAfterWrites(0, { streams: [out, err], exit: (code) => exits.push(code) });
      out.pending.forEach((cb) => cb());
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => process.nextTick(r));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(thrown).toEqual([]);
    expect(err.written).toEqual(['DATABASE_LEFT_RUNNING …\n', '']);
    expect(exits).toEqual([0]);
  });
});
