// `up`'s shutdown waits for the database's start up to the stop's deadline,
// never longer (`databaseAtShutdown`): a start that has not returned by then
// gets the folder's stop with what remains of the budget, and the report says
// what was left. Fake timers, no cluster.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StopResult } from '../lib/postgres.ts';
import { DATABASE_LEFT_LINE, databaseAtShutdown, shutdownReport } from '../lib/stop-signals.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

function calls() {
  const folderStops: number[] = [];
  const handleStops: number[] = [];
  const order: string[] = [];
  return {
    folderStops,
    handleStops,
    order,
    stopServices: async () => {
      order.push('services');
    },
    stopFolder: async (budgetMs: number): Promise<StopResult> => {
      order.push('folder');
      folderStops.push(budgetMs);
      return { state: 'still-running', pid: 77, budgetMs };
    },
    handle: {
      stop: async (budgetMs: number): Promise<StopResult> => {
        order.push('handle');
        handleStops.push(budgetMs);
        return { state: 'stopped', pid: 77 };
      },
    },
    stateOfFailure: (): StopResult => ({ state: 'absent', detail: 'unused' }),
  };
}

describe('databaseAtShutdown @cap:installer-et-demarrer/moteur', () => {
  it('a start that never returns: at the deadline, the folder stop goes out once, and the report says the database was left', async () => {
    const c = calls();
    let settled: Awaited<ReturnType<typeof databaseAtShutdown>> | null = null;
    void databaseAtShutdown({
      start: new Promise<never>(() => {}),
      deadline: Date.now() + 10_000,
      stopServices: c.stopServices,
      stopFolder: c.stopFolder,
      stateOfFailure: c.stateOfFailure,
    }).then((r) => (settled = r));

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBeNull();
    expect(c.folderStops).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).not.toBeNull();
    const r = settled!;
    expect(r.start).toBe('late');
    expect(c.order).toEqual(['services', 'folder']);
    expect(c.folderStops).toEqual([0]);
    const report = shutdownReport('/data', r.database, r.budgetMs, 'foreground');
    expect(report.stdout.at(-1)!.text).toBe(DATABASE_LEFT_LINE);
    expect(report.stderr[0]).toContain('DATABASE_LEFT_RUNNING dataDir=/data pid=77');
  });

  it('a start that returns before the deadline: its handle stops it with what remains, the folder stop never runs', async () => {
    const c = calls();
    let release: (h: typeof c.handle) => void = () => {};
    const start = new Promise<typeof c.handle>((resolve) => (release = resolve));
    let settled: Awaited<ReturnType<typeof databaseAtShutdown>> | null = null;
    void databaseAtShutdown({
      start,
      deadline: Date.now() + 10_000,
      stopServices: c.stopServices,
      stopFolder: c.stopFolder,
      stateOfFailure: c.stateOfFailure,
    }).then((r) => (settled = r));

    await vi.advanceTimersByTimeAsync(4_000);
    release(c.handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toBeNull();
    expect(settled!.start).toBe('returned');
    expect(c.order).toEqual(['services', 'handle']);
    expect(c.handleStops).toEqual([6_000]);
    expect(c.folderStops).toEqual([]);
    expect(settled!.database).toEqual({ state: 'stopped', pid: 77 });
    // Nothing fires later.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.folderStops).toEqual([]);
  });

  it('a start that failed: the state its own stop read, no second stop', async () => {
    const c = calls();
    const failure = new Error('stopped');
    const r = await databaseAtShutdown({
      start: Promise.reject(failure),
      deadline: Date.now() + 10_000,
      stopServices: c.stopServices,
      stopFolder: c.stopFolder,
      stateOfFailure: (err) =>
        err === failure ? { state: 'stopped', pid: 5 } : { state: 'absent', detail: 'other' },
    });
    expect(r.start).toBe('failed');
    expect(r.database).toEqual({ state: 'stopped', pid: 5 });
    expect(c.order).toEqual(['services']);
  });
});
