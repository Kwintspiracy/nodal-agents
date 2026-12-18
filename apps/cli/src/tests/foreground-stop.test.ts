// foreground-stop.test.ts — `up` in the foreground, stopped: the record of the
// processes never cuts the teardown short.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopForeground, type ForegroundStopSteps } from '../lib/foreground-stop.ts';
import type { ProcessRecord } from '../lib/processes.ts';

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  const keep = (...args: unknown[]): void => {
    printed.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
});
afterEach(() => vi.restoreAllMocks());

const WORKER: ProcessRecord = { pid: 4242, name: 'next-server' } as ProcessRecord;

/** The steps, each writing what it did into `done`; `fail` names those that throw. */
function steps(done: string[], fail: { read?: Error; clear?: Error } = {}): ForegroundStopSteps {
  return {
    readRecorded: () => {
      if (fail.read) throw fail.read;
      done.push('read');
      return [WORKER];
    },
    stopHeld: async () => {
      done.push('held stopped');
    },
    sweep: async (recorded) => {
      done.push(`swept ${recorded.map((r) => r.pid).join(',') || 'nothing'}`);
      return recorded;
    },
    stopDatabase: async () => {
      done.push('database stopped');
    },
    clearRecord: () => {
      if (fail.clear) throw fail.clear;
      done.push('record cleared');
    },
  };
}

describe('up in the foreground, stopped @cap:installer-et-demarrer/moteur', () => {
  it('stops everything in reverse order of start and clears the record', async () => {
    const done: string[] = [];
    expect(await stopForeground(steps(done))).toBe(0);
    expect(done).toEqual([
      'read',
      'held stopped',
      'swept 4242',
      'database stopped',
      'record cleared',
    ]);
    expect(printed.at(-1)).toContain('Stopped. Goodbye!');
  });

  it('a record that cannot be read is said, and the database is still stopped', async () => {
    const done: string[] = [];
    const code = await stopForeground(
      steps(done, { read: new Error('The record of the processes at X cannot be read: EACCES') }),
    );
    expect(done).toEqual(['held stopped', 'swept nothing', 'database stopped', 'record cleared']);
    expect(printed.join('\n')).toContain('The record of the processes at X cannot be read: EACCES');
    expect(code).toBe(0);
  });

  it('a record that cannot be written is said, after everything is stopped, and the exit code is 1', async () => {
    const done: string[] = [];
    const code = await stopForeground(
      steps(done, {
        clear: new Error('The record of the processes at X could not be written: ENOSPC'),
      }),
    );
    expect(done).toEqual(['read', 'held stopped', 'swept 4242', 'database stopped']);
    const out = printed.join('\n');
    expect(out).toContain('could not be written: ENOSPC');
    expect(out).toContain('Stopped, but the record of the processes was not cleared.');
    expect(out).not.toContain('Goodbye');
    expect(code).toBe(1);
  });
});
