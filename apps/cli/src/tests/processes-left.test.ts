import { describe, expect, it } from 'vitest';
import type { ProcessRecord } from '../lib/processes.ts';
import {
  chooseProcessReader,
  descendantsStartedAfter,
  stopConfirmed,
  type ProcessHold,
} from './processes-left.ts';

function table(...rows: Array<[pid: number, ppid: number, startedAt: string]>) {
  return new Map<number, ProcessRecord>(
    rows.map(([pid, ppid, startedAt]) => [pid, { pid, ppid, startedAt, name: 'x.exe' }]),
  );
}

describe('the processes a test child left, read from the process table after it exited', () => {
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

describe('the reader of the processes a test child left, chosen by what the machine offers', () => {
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

/**
 * A machine double: processes by number, each with an identity and a state.
 * What the test reads is which processes still run, never a count of calls.
 */
function machine(procs: Record<number, string>) {
  const running = new Map<number, string>(Object.entries(procs).map(([k, v]) => [Number(k), v]));
  const failHold = new Set<number>();
  const failKill = new Set<number>();
  /** These end on their own between `alive()` and the signal. */
  const endBeforeSignal = new Set<number>();
  /** The numbers held right now, and those held when the second reading ran. */
  const heldNow = new Set<number>();
  let heldAtReread: number[] | null = null;
  let rereadFails = false;
  /** Between the reading and the hold, `pid` ends and its number goes to a process `identity`. */
  const reuse = (pid: number, identity: string) => running.set(pid, identity);
  const hold = async (pid: number): Promise<ProcessHold> => {
    if (failHold.has(pid)) throw new Error(`OpenProcess error 5 on ${pid}`);
    const heldIdentity = running.get(pid);
    heldNow.add(pid);
    return {
      alive: () => heldIdentity !== undefined && running.get(pid) === heldIdentity,
      kill: () => {
        if (failKill.has(pid)) throw new Error(`TerminateProcess failed on ${pid}`);
        if (endBeforeSignal.has(pid)) {
          running.delete(pid); // it ended on its own: no signal left
          return false;
        }
        running.delete(pid);
        return true;
      },
      release: () => heldNow.delete(pid),
    };
  };
  const reread = async (pids: number[]) => {
    if (rereadFails) throw new Error('Get-CimInstance timed out after 6000 ms');
    heldAtReread = [...heldNow].sort((a, b) => a - b);
    return new Map(
      pids.filter((p) => running.has(p)).map((p) => [p, running.get(p) as string] as const),
    );
  };
  return {
    deps: { hold, reread },
    running,
    reuse,
    failHold,
    failKill,
    endBeforeSignal,
    heldNow,
    heldAtReread: () => heldAtReread,
    failReread: () => (rereadFails = true),
  };
}

describe('the processes a test child left are stopped only through a hold, once their identity is confirmed', () => {
  it('a number reused between the reading and the hold is not stopped; the others are', async () => {
    const m = machine({ 300: '1000', 301: '1300', 302: '1400' });
    m.reuse(301, '9999'); // 301 ended; its number now names a stranger
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
        { pid: 302, identity: '1400' },
      ],
      m.deps,
    );
    expect({ result, running: [...m.running] }).toEqual({
      result: {
        stopped: [300, 302],
        notStopped: [{ pid: 301, why: 'it now names another process (9999, read as 1300)' }],
      },
      running: [[301, '9999']],
    });
  });

  it('a hold that cannot be opened, or a stop that throws: those are said, every other one is stopped', async () => {
    const m = machine({ 300: 'm', 301: 'm', 302: 'm', 303: 'm' });
    m.failHold.add(300);
    m.failKill.add(302);
    const result = await stopConfirmed(
      [300, 301, 302, 303].map((pid) => ({ pid, identity: 'm' })),
      m.deps,
    );
    expect({ result, running: [...m.running.keys()] }).toEqual({
      result: {
        stopped: [301, 303],
        notStopped: [
          { pid: 300, why: 'no hold on it: OpenProcess error 5 on 300' },
          { pid: 302, why: 'TerminateProcess failed on 302' },
        ],
      },
      running: [300, 302],
    });
  });

  it('a process already gone is nothing to stop, and nothing read stops nothing', async () => {
    const m = machine({ 400: 'x' });
    const gone = await stopConfirmed([{ pid: 300, identity: '1000' }], m.deps);
    const none = await stopConfirmed([], m.deps);
    expect({ gone, none, running: [...m.running] }).toEqual({
      gone: { stopped: [], notStopped: [] },
      none: { stopped: [], notStopped: [] },
      running: [[400, 'x']],
    });
  });

  it('the second reading fails: nothing is stopped, each one said', async () => {
    const m = machine({ 300: '1000', 301: '1300' });
    m.failReread();
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
      ],
      m.deps,
    );
    expect({ result, running: [...m.running.keys()] }).toEqual({
      result: {
        stopped: [],
        notStopped: [
          { pid: 300, why: 'not read again: Get-CimInstance timed out after 6000 ms' },
          { pid: 301, why: 'not read again: Get-CimInstance timed out after 6000 ms' },
        ],
      },
      running: [300, 301],
    });
  });

  it('the second reading runs while every process read is held, and every hold is released after', async () => {
    const m = machine({ 300: '1000', 301: '1300' });
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
      ],
      m.deps,
    );
    expect({ result, heldAtReread: m.heldAtReread(), heldAfter: [...m.heldNow] }).toEqual({
      result: { stopped: [300, 301], notStopped: [] },
      heldAtReread: [300, 301],
      heldAfter: [],
    });
  });

  it('a process that ends on its own between the check and the signal is not counted as stopped', async () => {
    const m = machine({ 300: '1000', 301: '1300' });
    m.endBeforeSignal.add(300);
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
      ],
      m.deps,
    );
    expect({ result, running: [...m.running] }).toEqual({
      result: { stopped: [301], notStopped: [] },
      running: [],
    });
  });

  it('one number missing from a second reading that succeeded: that one said, the others stopped', async () => {
    const m = machine({ 300: '1000', 301: '1300', 302: '1400' });
    // 301 still runs (held) but the second reading does not list it.
    const reread = m.deps.reread;
    const deps = {
      hold: m.deps.hold,
      reread: async (pids: number[]) => {
        const now = await reread(pids);
        now.delete(301);
        return now;
      },
    };
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
        { pid: 302, identity: '1400' },
      ],
      deps,
    );
    expect({ result, running: [...m.running] }).toEqual({
      result: {
        stopped: [300, 302],
        notStopped: [{ pid: 301, why: 'not found when read again' }],
      },
      running: [[301, '1300']],
    });
  });
});
