import { describe, expect, it } from 'vitest';
import type { ProcessRecord } from '../lib/processes.ts';
import { descendantsStartedAfter } from './descendants-started-after.ts';

function table(...rows: Array<[pid: number, ppid: number, startedAt: string]>) {
  return new Map<number, ProcessRecord>(
    rows.map(([pid, ppid, startedAt]) => [pid, { pid, ppid, startedAt, name: 'x.exe' }]),
  );
}

describe('the processes a test child left, read from the process table after it exited @cap:installer-et-demarrer/moteur', () => {
  it('a process older than the floor, whose dead parent carried the same number, is not returned, nor anything under it; the child’s own tree is', () => {
    // 100 is the child, gone. 200 is a stranger's program whose parent, long
    // dead, was also numbered 100; 201 was started by that stranger later.
    // 300 and 301 are the child's own. The ticks have different lengths: a
    // comparison of the strings would read 999 as after 1000.
    const t = table(
      [200, 100, '999'],
      [201, 200, '1500'],
      [300, 100, '1000'],
      [301, 300, '1300'],
      [400, 1, '2000'],
    );
    expect(
      descendantsStartedAfter(t, 100, '1000')
        .map((p) => p.pid)
        .sort((a, b) => a - b),
    ).toEqual([300, 301]);
  });

  it('real ticks, nothing after the floor: nothing is returned', () => {
    const t = table([5000, 4000, '639010123456789012'], [5001, 5000, '639010123456789013']);
    expect(descendantsStartedAfter(t, 4000, '639010123456789014')).toEqual([]);
    expect(descendantsStartedAfter(t, 4000, '639010123456789012').map((p) => p.pid)).toEqual([
      5000, 5001,
    ]);
  });
});
