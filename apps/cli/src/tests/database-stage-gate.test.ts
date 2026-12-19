// The gate of the database-stage fixture (database-stage-gate.ts, #1311): the
// stage's database is stopped only once the test has released it, by the
// handle the stage handed back, and a stop that leaves it running fails.
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { StopResult } from '../lib/postgres.ts';
import {
  HELD_LINE,
  RELEASED_LINE,
  STOPPED_LINE,
  holdThenStop,
  inputClosed,
  releaseDue,
} from './database-stage-gate.ts';

interface Database {
  name: string;
}

/** A stage that hands `database` to the fixture, as `withStartedDatabase` does, and records it. */
function fakeStage(events: string[], database: Database) {
  return async (then: (d: Database) => Promise<void>): Promise<void> => {
    events.push('stage: lock taken, database started');
    try {
      await then(database);
    } finally {
      events.push('stage: lock released');
    }
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets every pending callback run, timers included, so that what can happen has happened. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe('holdThenStop', () => {
  it('holds the database until the test releases it, then stops it by the handle the stage gave', async () => {
    const events: string[] = [];
    const release = deferred();
    const db = { name: 'the stage database' };
    const done = holdThenStop(
      fakeStage(events, db),
      async (d): Promise<StopResult> => {
        events.push(`stop: ${d.name}`);
        return { state: 'stopped', pid: 4242 };
      },
      { released: release.promise, write: (l) => events.push(`said: ${l}`) },
    );

    await settle();
    // Held: nothing stopped, the lock still taken, however long the test takes.
    expect(events).toEqual([
      'stage: lock taken, database started',
      `said: ${HELD_LINE} ${process.pid}`,
    ]);

    release.resolve();
    await done;
    expect(events).toEqual([
      'stage: lock taken, database started',
      `said: ${HELD_LINE} ${process.pid}`,
      `said: ${RELEASED_LINE}`,
      'stop: the stage database',
      `said: ${STOPPED_LINE} pid 4242`,
      'stage: lock released',
    ]);
  });

  it('a release that came before the stage was over: it stops as soon as the stage is over', async () => {
    const events: string[] = [];
    await holdThenStop(
      fakeStage(events, { name: 'db' }),
      async (): Promise<StopResult> => {
        events.push('stop');
        return { state: 'stopped', pid: 1 };
      },
      { released: Promise.resolve(), write: (l) => events.push(`said: ${l}`) },
    );
    expect(events).toEqual([
      'stage: lock taken, database started',
      `said: ${HELD_LINE} ${process.pid}`,
      `said: ${RELEASED_LINE}`,
      'stop',
      `said: ${STOPPED_LINE} pid 1`,
      'stage: lock released',
    ]);
  });

  it('a stop that does not answer `stopped` fails, naming what it left, and the lock is still released', async () => {
    const answers: StopResult[] = [
      { state: 'still-running', pid: 77, budgetMs: 1000 },
      { state: 'absent', detail: 'no postmaster claims the folder' },
      { state: 'refused', pid: 78, code: 'FOREIGN', detail: 'not this install' },
    ];
    for (const answer of answers) {
      const events: string[] = [];
      const failed = await holdThenStop(fakeStage(events, { name: 'db' }), async () => answer, {
        released: Promise.resolve(),
        write: (l) => events.push(`said: ${l}`),
      }).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(failed, answer.state).toMatch(/^the database stage's cluster was not stopped/);
      expect(
        events.some((e) => e.includes(STOPPED_LINE)),
        answer.state,
      ).toBe(false);
      expect(events.at(-1), answer.state).toBe('stage: lock released');
    }
  });

  it('a stage that fails: its own error, nothing held, nothing stopped here', async () => {
    const events: string[] = [];
    const stageError = new Error('EMBEDDED_POSTGRES_PASSWORD_NOT_SET: read-only transaction');
    const failed = await holdThenStop(
      async () => {
        throw stageError;
      },
      async (): Promise<StopResult> => {
        events.push('stop');
        return { state: 'stopped', pid: 1 };
      },
      { released: Promise.resolve(), write: (l) => events.push(`said: ${l}`) },
    ).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failed).toBe(stageError);
    expect(events).toEqual([]);
  });
});

describe('releaseDue', () => {
  const held = { held: true, ended: false };
  const ended = { held: false, ended: true };
  const starting = { held: false, ended: false };

  it('never while a launcher has neither held nor ended, whatever else holds', () => {
    for (const launchers of [[held, starting], [starting, held], [ended, starting], [starting]]) {
      expect(releaseDue({ conditionHeld: true, launchers })).toBe(false);
      expect(releaseDue({ conditionHeld: false, launchers })).toBe(false);
    }
  });

  it("never before the case's own condition holds, every launcher held or ended", () => {
    for (const launchers of [[held], [held, ended], [ended, held]]) {
      expect(releaseDue({ conditionHeld: false, launchers })).toBe(false);
    }
  });

  it('once the condition holds and every launcher held or ended, at once', () => {
    for (const launchers of [[held], [held, ended], [ended, held], [held, held], [ended]]) {
      expect(releaseDue({ conditionHeld: true, launchers })).toBe(true);
    }
  });
});

describe('inputClosed', () => {
  it('settles once the input is closed, not before', async () => {
    const input = new PassThrough();
    let closed = false;
    void inputClosed(input).then(() => (closed = true));
    input.write('anything the test may send is dropped\n');
    await settle();
    expect(closed).toBe(false);
    input.end();
    await settle();
    expect(closed).toBe(true);
  });

  it('an input destroyed without an end still releases', async () => {
    const input = new PassThrough();
    const released = inputClosed(input);
    input.destroy();
    await expect(released).resolves.toBeUndefined();
  });
});
