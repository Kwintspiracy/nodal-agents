// stop-signals.ts — the signals that stop a foreground `up`, and what a
// stopping `up` says about its database.
//
// What each signal IS comes from libuv, which Node bundles
// (`src/win/signal.c`, `uv__signal_control_handler`, l.116-139 in v1.52.1):
// on Windows, CTRL_C_EVENT is delivered as SIGINT, CTRL_BREAK_EVENT as
// SIGBREAK, and CTRL_CLOSE_EVENT (the console window closed) as SIGHUP, after
// which libuv's handler sleeps forever and Windows ends the process on its own
// clock. On POSIX, SIGHUP is the terminal hanging up, and SIGTERM is what a
// supervisor sends (launchd, systemd).
//
// Every signal stops `up` the same way (`shutdown` in `up`), with the same
// budget (`CLUSTER_STOP_BUDGET_MS`, counted from the signal), from before the
// database's start: a signal during the start ends the start, which stops
// what it launched (`startEmbeddedPostgres`). What the closing of Windows'
// console leaves no time to stop is stopped by `nodal-agents down`, or swept
// by the next `up`.

import { describeStopResult, type StopResult } from './postgres.ts';

/** The signals that stop a foreground `up`, per system. */
export const STOP_SIGNALS = {
  win32: ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'],
  posix: ['SIGINT', 'SIGTERM', 'SIGHUP'],
} as const satisfies Record<'win32' | 'posix', readonly NodeJS.Signals[]>;

/** The stop signals of `platform`. */
export function stopSignalsOf(platform: NodeJS.Platform): readonly NodeJS.Signals[] {
  return STOP_SIGNALS[platform === 'win32' ? 'win32' : 'posix'];
}

/** The last line of a stop that left nothing running. */
export const STOPPED_LINE = 'Stopped. Goodbye!';

/** The last line of a stop that may have left the database running. */
export const DATABASE_LEFT_LINE =
  'Nodal-Agents stopped, but not its database: run `nodal-agents down` to stop it.';

/** What a stopping `up` writes, once its database's stop has answered. */
export interface ShutdownReport {
  /** The launcher log's `shutdown-database` detail. */
  log: string;
  /** Standard output, in order: the database's state, then the last line. */
  stdout: { tone: 'gray' | 'yellow' | 'green'; text: string }[];
  /** Standard error: empty when nothing was left running. */
  stderr: string[];
}

/**
 * What a stopping `up` says, from what the database's stop answered. The last
 * line says what happened: "Stopped. Goodbye!" only when the database is
 * `stopped` or `absent`. Any other answer may leave it running: the last line
 * says so and names the command that stops it, on stdout and on stderr, with
 * the data directory and the pid when it was read.
 *
 * `up` exits 0 whatever this says (a supervisor restarts `up` on a non-zero
 * exit, `autostart.ts`): what is left is SAID, not signalled by the code.
 */
export function shutdownReport(
  dataDir: string,
  result: StopResult,
  budgetMs: number,
): ShutdownReport {
  const facts = `state=${result.state} budgetMs=${budgetMs}`;
  const state = describeStopResult(result);
  if (result.state === 'stopped' || result.state === 'absent') {
    return {
      log: facts,
      stdout: [
        { tone: 'gray', text: state },
        { tone: 'green', text: STOPPED_LINE },
      ],
      stderr: [],
    };
  }
  const pid = result.pid === null ? 'unread' : String(result.pid);
  const left = `DATABASE_LEFT_RUNNING dataDir=${dataDir} pid=${pid}: ${state} ${DATABASE_LEFT_LINE}`;
  return {
    log: `${facts} ${left}`,
    stdout: [
      { tone: 'yellow', text: state },
      { tone: 'yellow', text: DATABASE_LEFT_LINE },
    ],
    stderr: [left],
  };
}

/** What the database's start had become when the shutdown read it. */
export type StartAtShutdown = 'returned' | 'failed' | 'late';

/**
 * The database's state at the end of `up`'s shutdown, by the stop's
 * `deadline` whatever step the start is at:
 *   · the start is waited for up to the deadline, never longer;
 *   · the services are stopped (`stopServices`);
 *   · a start that returned is stopped through its handle, with what remains
 *     of the budget; a start that failed carries the state its own stop read
 *     (`stateOfFailure`); a start still running at the deadline gets the
 *     folder's stop (`stopFolder`) with what remains, zero at that point: the
 *     stop request goes out, and the state is read once.
 * A step of the start in flight at the deadline is not interrupted: it is
 * left to the process's exit.
 */
export async function databaseAtShutdown<
  H extends { stop(budgetMs: number): Promise<StopResult> },
>(deps: {
  start: Promise<H>;
  deadline: number;
  stopServices: () => Promise<void>;
  stopFolder: (budgetMs: number) => Promise<StopResult>;
  stateOfFailure: (error: unknown) => StopResult;
}): Promise<{ database: StopResult; budgetMs: number; start: StartAtShutdown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ kind: 'late' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'late' }), Math.max(0, deps.deadline - Date.now()));
  });
  const start = await Promise.race([
    deps.start.then(
      (handle) => ({ kind: 'returned' as const, handle }),
      (error: unknown) => ({ kind: 'failed' as const, error }),
    ),
    late,
  ]);
  clearTimeout(timer);
  await deps.stopServices();
  const budgetMs = Math.max(0, deps.deadline - Date.now());
  const database =
    start.kind === 'returned'
      ? await start.handle.stop(budgetMs)
      : start.kind === 'failed'
        ? deps.stateOfFailure(start.error)
        : await deps.stopFolder(budgetMs);
  return { database, budgetMs, start: start.kind };
}
