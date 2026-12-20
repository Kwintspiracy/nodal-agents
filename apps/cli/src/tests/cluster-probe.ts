// cluster-probe.ts — the decisions of `embedded-postgres-available.ts`, with
// what they act on passed in, so that they are tested without a cluster.
//
// Two of them:
//   - `probeCluster`: start a cluster, register it for the test kit's reaper,
//     and never lose it. Everything that can fail before the start (the
//     pg_ctl path) is resolved first; anything that throws after a successful
//     start stops that cluster before the answer is given. A cluster that then
//     cannot be stopped is not an answer about the machine: it throws, naming
//     its folder.
//   - `decideClusterProbe`: what a file does with the answer. Where a real
//     cluster is REQUIRED (`NODAL_REAL_POSTGRES=1`, set wherever a workflow
//     runs the CLI's test files: ci.yml's unit-test step, qa.yml's
//     per-package coverage step, and, since #1263, CI Windows' unit-test step),
//     a failed start is an error, with the reason the start gave: a regression
//     that breaks the start turns the run red instead of skipping the proof.
//     Elsewhere a failed start is a skip, with that reason in it (a
//     contributor's machine).
//
// And the one stop of a real cluster by a test, `stopRealCluster`: every test
// that stops a real cluster goes through it, in an assertion as in a cleanup
// (#1330).

import { untilAnswered } from '@nodal-agents/test-kit';
import type { DownResult } from '../commands/down.ts';
import { describeStopResult, type StopResult } from '../lib/postgres.ts';

/** The variable that says a real cluster is required on this machine. */
export const REAL_POSTGRES_REQUIRED_ENV = 'NODAL_REAL_POSTGRES';

/** The part of a started cluster the probe acts on: its one stop, which says what it found. */
export interface StartedCluster {
  stop: () => Promise<StopResult>;
}

/**
 * The budget of the questions of ONE `stopRealCluster`, part of the addition
 * of every case that calls it. One stop reads the process table at most twice
 * before it can say UNCONFIRMED, each a PowerShell bounded at 10 s
 * (postgres.ts:257, `postgresProcessesForDataDir`; postgres.ts:330,
 * `queryPidDirectWin`): 30 s leaves room for a second question after a first
 * one that got no answer. The 10 s is not copied here.
 */
export const STOP_QUESTIONS_BUDGET_MS = 30_000;

/**
 * The stop's answer "the system did not answer in time": `refused` with
 * `UNCONFIRMED`. On Windows it is what the stop says when its reading of the
 * process table (a PowerShell bounded at 10 s, postgres.ts) gives nothing to
 * confirm the postmaster with. It is given before anything is signalled
 * (postgres.ts, `stopCluster`), so asking again changes nothing on the machine.
 */
export function unconfirmedStop(result: StopResult): boolean {
  return result.state === 'refused' && result.code === 'UNCONFIRMED';
}

/**
 * The stop of a real cluster by a test: a question to the real system,
 * asked again while it answers UNCONFIRMED, within `budgetMs` (`untilAnswered`).
 * Any other answer (stopped, absent, FOREIGN, ROOT, still-running...) is
 * returned at once, for the case to compare. A test never asserts that the
 * machine answers within the product's bound.
 */
export function stopRealCluster(
  what: string,
  stop: () => Promise<StopResult>,
  budgetMs: number = STOP_QUESTIONS_BUDGET_MS,
): Promise<StopResult> {
  return untilAnswered(what, stop, unconfirmedStop, budgetMs);
}

/**
 * The same question asked through `down`: `down` stops the cluster through the
 * same stop, and says UNCONFIRMED as `postgres` left `unconfirmed` (down.ts,
 * `stopPostgresGracefully`). Asked again while it says that, within
 * `budgetMs`; any other result is returned at once. A second `down` finds
 * what the first stopped already stopped.
 */
export function downRealCluster(
  what: string,
  down: () => Promise<DownResult>,
  budgetMs: number = STOP_QUESTIONS_BUDGET_MS,
): Promise<DownResult> {
  return untilAnswered(
    what,
    down,
    (result) =>
      result.unstopped.some((u) => u.service === 'postgres' && u.reason === 'unconfirmed'),
    budgetMs,
  );
}

/**
 * Stop a cluster a test started, and throw unless it is gone. The stop never
 * throws: it says what it found (`stopCluster`), so a caller that dropped its
 * result would leave a running postmaster unseen.
 */
export async function stopTestCluster(
  handle: StartedCluster,
  budgetMs: number = STOP_QUESTIONS_BUDGET_MS,
): Promise<void> {
  const result = await stopRealCluster('the stop of a test cluster', () => handle.stop(), budgetMs);
  if (result.state !== 'stopped' && result.state !== 'absent') {
    throw new Error(describeStopResult(result));
  }
}

/** What the probe acts on, passed in. */
export interface ClusterProbeDeps<H extends StartedCluster> {
  /** The pg_ctl path, resolved BEFORE anything is started. */
  resolvePgCtl: () => Promise<string | null>;
  /** Runs `fn` under the machine's cluster-start lock. */
  underStartLock: <T>(fn: () => Promise<T>) => Promise<T>;
  pickPort: () => Promise<number>;
  start: (port: number) => Promise<H>;
  register: (entry: { port: number; pgCtl: string | null }) => void;
}

export type ClusterProbeOutcome<H> = { handle: H } | { reason: string };

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Start and register a cluster. A failure before or during the start is the
 * outcome's reason; a failure after it stops the cluster first. Throws only
 * when a cluster it started cannot be stopped.
 */
export async function probeCluster<H extends StartedCluster>(
  deps: ClusterProbeDeps<H>,
  folder: string,
): Promise<ClusterProbeOutcome<H>> {
  let pgCtl: string | null;
  try {
    pgCtl = await deps.resolvePgCtl();
  } catch (err) {
    return { reason: messageOf(err) };
  }
  const started: { handle: H | null } = { handle: null };
  try {
    const handle = await deps.underStartLock(async () => {
      const port = await deps.pickPort();
      started.handle = await deps.start(port);
      deps.register({ port, pgCtl });
      return started.handle;
    });
    return { handle };
  } catch (err) {
    const reason = messageOf(err);
    if (started.handle !== null) {
      try {
        await stopTestCluster(started.handle);
      } catch (stopErr) {
        throw new Error(
          `the probe started a cluster, then failed (${reason}), and could not stop it ` +
            `(${messageOf(stopErr)}): a postmaster may still be running against ${folder}`,
        );
      }
    }
    return { reason };
  }
}

/** What a file does with the probe's outcome. Throws where a cluster is required and none started. */
export function decideClusterProbe<H>(
  outcome: ClusterProbeOutcome<H>,
  required: boolean,
): { available: true; handle: H } | { available: false; reason: string } {
  if ('handle' in outcome) return { available: true, handle: outcome.handle };
  if (required) {
    throw new Error(
      `${REAL_POSTGRES_REQUIRED_ENV}=1: this machine must start a real cluster, and it did not: ${outcome.reason}`,
    );
  }
  return { available: false, reason: outcome.reason };
}
