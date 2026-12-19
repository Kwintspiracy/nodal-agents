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
 * What the test reads is which processes still run, and which holds are open,
 * never a count of calls.
 *
 * The double is the worst of each system for the code it proves, and each cell
 * of its column says which system it takes from:
 *   - the HOLD of Windows (`watchProcess`, packages/test-kit/src/process-watch.ts):
 *     it pins the number while open and throws once released, so it is the
 *     only system where a hold released too early shows; on Unix the hold
 *     holds nothing;
 *   - the SIGNAL of Unix: only SIGKILL surely ends a process. On Windows,
 *     Node's documentation (page `process`, "Signal events") says: "Sending
 *     `SIGINT`, `SIGTERM`, and `SIGKILL` will cause the unconditional
 *     termination of the target process".
 *
 * The Unix column says what the code asks. Every answer there is about the
 * NUMBER, asked again at each call, never about a process: a number taken up
 * by another process answers for that one (the limit written in the header of
 * `processes-left.ts`), and what a process that ended but was not yet reaped by
 * its parent answers is not measured.
 *
 * | Behaviour                              | Windows (`process-watch.ts`)                       | Unix (`process-watch.ts`): what is asked  | The double            |
 * |----------------------------------------|----------------------------------------------------|-------------------------------------------|-----------------------|
 * | hold on a number naming nothing        | a dead hold, and it stays dead: `alive` false, `kill` false (l.135-142) | a hold on the number; `alive` asks it again at each call (l.120-127) | Windows: a dead hold stays dead |
 * | hold refused for another reason        | throws `watchProcess(pid): OpenProcess error N` (l.144) | never throws                          | Windows: `failHold`, its text |
 * | `alive()` while held                   | the exit code of the held process (l.155-163)      | `kill(pid, 0)` on the number, EPERM counts (l.101-108) | both: the identity held still runs |
 * | `alive()` after the process ended      | false; the number stays pinned while held          | `kill(pid, 0)` on the number: true again if the number was taken up; a process ended but not reaped: not measured | Windows: false; `reuse` throws on a held number |
 * | `alive()` that throws                  | `GetExitCodeProcess` failed: throws `watchProcess(pid): GetExitCodeProcess error N` (l.158-161) | never throws          | Windows: `failAlive`, its text |
 * | `kill()`                               | through `alive()`, then the signal; `true` when sent (l.150-154, 174-183) | the same, on the number (l.126) | both: through `alive()`, `true` when sent |
 * | process ends between `alive` and signal | ESRCH, `false` (l.181); measured: ten of ten on a CI Windows runner, a held child that ended, `process.kill(pid, 'SIGKILL')` → `kill ESRCH` (run 50424826668) | ESRCH, `false` (l.181) when the number names nothing; a number taken up receives the signal, `true` | Windows (measured): `endBeforeSignal`, `false` |
 * | `kill()` that throws                   | any error but ESRCH, rethrown (l.182)              | the same                                  | both: `failKill`, `kill EPERM` |
 * | the signal                             | `process.kill(pid, signal)` (l.177); SIGKILL terminates the process unconditionally ("Signal events", above) | delivered to the number; a process may ignore SIGTERM | Unix: only SIGKILL ends a process; another signal leaves and the process runs on |
 * | `alive()` / `kill()` after `release()` | throw `watchProcess(pid): read after release` (l.156, 153) | still answer (`release` does nothing) | Windows: they throw   |
 * | `release()` twice                      | the second does nothing (l.166)                    | does nothing                              | both: the second does nothing |
 * | `release()` that throws                | never (`CloseHandle`'s answer is not read, l.168)  | never                                     | neither: `failRelease`, to prove the guard of `stopConfirmed` |
 */
function machine(procs: Record<number, string>) {
  const running = new Map<number, string>(Object.entries(procs).map(([k, v]) => [Number(k), v]));
  const failHold = new Set<number>();
  const failKill = new Set<number>();
  const failAlive = new Set<number>();
  const failRelease = new Set<number>();
  /** These end on their own between `alive()` and the signal. */
  const endBeforeSignal = new Set<number>();
  /** The numbers whose hold is open right now, and those open when the second reading ran. */
  const heldNow = new Set<number>();
  let heldAtReread: number[] | null = null;
  let rereadFails = false;
  /** Between the reading and the hold, `pid` ends and its number goes to a process `identity`. */
  const reuse = (pid: number, identity: string) => {
    // Windows keeps a held process's number from going to another one.
    if (heldNow.has(pid)) throw new Error(`double: ${pid} is held, its number cannot be reused`);
    running.set(pid, identity);
  };
  const hold = async (pid: number): Promise<ProcessHold> => {
    if (failHold.has(pid)) throw new Error(`watchProcess(${pid}): OpenProcess error 5`);
    const heldIdentity = running.get(pid);
    if (heldIdentity === undefined) {
      // The number names nothing: a dead hold, which never throws.
      return { alive: () => false, kill: () => false, release: () => undefined };
    }
    heldNow.add(pid);
    let open = true;
    const alive = (): boolean => {
      if (!open) throw new Error(`watchProcess(${pid}): read after release`);
      if (failAlive.has(pid)) throw new Error(`watchProcess(${pid}): GetExitCodeProcess error 6`);
      return running.get(pid) === heldIdentity;
    };
    return {
      alive,
      kill: (signal) => {
        if (!alive()) return false;
        if (failKill.has(pid)) throw new Error('kill EPERM');
        if (endBeforeSignal.has(pid)) {
          running.delete(pid); // ESRCH: it ended on its own, no signal left
          return false;
        }
        // The signal left; only SIGKILL ends a process here (Unix's rule).
        if (signal === 'SIGKILL') running.delete(pid);
        return true;
      },
      release: () => {
        if (!open) return;
        if (failRelease.has(pid)) throw new Error(`CloseHandle failed on ${pid}`);
        open = false;
        heldNow.delete(pid);
      },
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
    failAlive,
    failRelease,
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
          { pid: 300, why: 'no hold on it: watchProcess(300): OpenProcess error 5' },
          { pid: 302, why: 'kill EPERM' },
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

  it('the second reading runs while every process read is held, each stop goes through a hold still open, and every hold is released after', async () => {
    const m = machine({ 300: '1000', 301: '1300' });
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
      ],
      m.deps,
    );
    expect({
      result,
      heldAtReread: m.heldAtReread(),
      running: [...m.running],
      heldAfter: [...m.heldNow],
    }).toEqual({
      result: { stopped: [300, 301], notStopped: [] },
      heldAtReread: [300, 301],
      running: [],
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

  it('a hold whose release throws changes nothing in the result, and every other hold is released', async () => {
    const m = machine({ 300: '1000', 301: '1300', 302: '1400' });
    m.failRelease.add(300);
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
        { pid: 302, identity: '1400' },
      ],
      m.deps,
    );
    expect({ result, running: [...m.running], heldAfter: [...m.heldNow] }).toEqual({
      result: { stopped: [300, 301, 302], notStopped: [] },
      running: [],
      heldAfter: [300],
    });
  });

  it('a hold whose state cannot be read is said; the others are stopped, and every hold is released', async () => {
    const m = machine({ 300: '1000', 301: '1300', 302: '1400' });
    m.failAlive.add(301);
    const result = await stopConfirmed(
      [
        { pid: 300, identity: '1000' },
        { pid: 301, identity: '1300' },
        { pid: 302, identity: '1400' },
      ],
      m.deps,
    );
    expect({ result, running: [...m.running], heldAfter: [...m.heldNow] }).toEqual({
      result: {
        stopped: [300, 302],
        notStopped: [{ pid: 301, why: 'watchProcess(301): GetExitCodeProcess error 6' }],
      },
      running: [[301, '1300']],
      heldAfter: [],
    });
  });
});
