// database-stage-gate.ts — how the database-stage fixture ends (#1311).
//
// The password cases of postgres-password.pg.test.ts need `up`'s database
// stage to run whole (start lock, config.json, the cluster and its password,
// migrations, journal, master key, seed) and then to end, without ever
// reaching the runner or the web. They used to end it by stopping the cluster
// under a real `up` once it said "Postgres ready", hoping the stop landed
// before `up` started its services: decided by which side was faster (#1311).
//
// The fixture (fixtures/database-stage.fixture.ts) runs the same stage through
// `withStartedDatabase`, the function `up` itself calls, and then HOLDS: it
// says so, waits until the test closes its standard input, and only then stops
// the database by the handle the stage handed back. When the stage ends is
// the test's decision, never a race. A gate the test holds, not a signal:
// under Windows a signal ends a process without its handler running.

import { describeStopResult, type StopResult } from '../lib/postgres.ts';

/** Said once the stage is over and the fixture waits for the test. */
export const HELD_LINE = 'DATABASE_STAGE_HELD';
/** Said once the test has closed the fixture's standard input. */
export const RELEASED_LINE = 'DATABASE_STAGE_RELEASED';
/** Said once the database is stopped by the stage's own handle. */
export const STOPPED_LINE = 'DATABASE_STAGE_STOPPED';

export interface GateIO {
  /** Settles once the test has closed the fixture's standard input. */
  released: Promise<void>;
  /** One line to the test (the fixture's standard output). */
  write: (line: string) => void;
}

/**
 * Run `stage` (`withStartedDatabase`), and inside it, with the start lock
 * still held: say it holds, wait for the release, stop the database through
 * `stop`. A stop that does not answer `stopped` is an error, said with the
 * state it left: nothing else stops it here. An error of the stage is thrown
 * as it is, and then nothing is held.
 */
export async function holdThenStop<D>(
  stage: (then: (database: D) => Promise<void>) => Promise<void>,
  stop: (database: D) => Promise<StopResult>,
  io: GateIO,
): Promise<void> {
  await stage(async (database) => {
    io.write(`${HELD_LINE} ${process.pid}`);
    await io.released;
    io.write(RELEASED_LINE);
    const result = await stop(database);
    if (result.state !== 'stopped') {
      throw new Error(
        `the database stage's cluster was not stopped by its handle: ${describeStopResult(result)}`,
      );
    }
    io.write(`${STOPPED_LINE} pid ${result.pid}`);
  });
}

export interface StageSeen {
  /** It said its stage is over and it holds (`HELD_LINE`). */
  held: boolean;
  /** It has exited. */
  ended: boolean;
}

/**
 * When the test releases the stages it launched: once the case's own
 * condition holds (or the case has none), and every launcher holds or has
 * ended. Never while one has neither: two starts launched at once must have
 * met at the start lock before the one that holds it lets it go, or the other
 * would take it freely afterwards and prove nothing about the lock (the reason
 * of 6df661111, which the cut answered with a two-second timer). No duration
 * decides it: a condition that never holds ends on the case's deadline, as a
 * failure.
 */
export function releaseDue(state: {
  conditionHeld: boolean;
  launchers: readonly StageSeen[];
}): boolean {
  return state.conditionHeld && state.launchers.every((l) => l.held || l.ended);
}

/**
 * Settles once `input` ends or closes: the test closed it. Listened to from
 * the fixture's first line, so that a release that comes before the stage is
 * over is not missed.
 */
export function inputClosed(input: NodeJS.ReadableStream): Promise<void> {
  return new Promise<void>((resolve) => {
    input.once('end', () => resolve());
    input.once('close', () => resolve());
    // Flowing, so that `end` is emitted; what is read is dropped.
    input.resume();
  });
}
