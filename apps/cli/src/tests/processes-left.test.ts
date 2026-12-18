import { describe, expect, it } from 'vitest';
import type { ProcessRecord } from '../lib/processes.ts';
import { chooseProcessReader, descendantsStartedAfter } from './processes-left.ts';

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

describe('the reader of the processes a test child left, chosen by what the machine offers @cap:installer-et-demarrer/moteur', () => {
  const answered = (available: boolean) => ({
    available,
    reason: available ? '' : 'Get-CimInstance timed out after 6000 ms',
  });

  it('every combination: the environment first, then the table, else none with the measured reason', () => {
    expect([
      chooseProcessReader({ procEnviron: true, processTable: answered(true) }),
      chooseProcessReader({ procEnviron: true, processTable: answered(false) }),
      chooseProcessReader({ procEnviron: false, processTable: answered(true) }),
      chooseProcessReader({ procEnviron: false, processTable: answered(false) }),
    ]).toEqual([
      { kind: 'environ' },
      { kind: 'environ' },
      { kind: 'table' },
      {
        kind: 'none',
        reason:
          'this machine offers no /proc environment to read, and no process table: Get-CimInstance timed out after 6000 ms',
      },
    ]);
  });
});
