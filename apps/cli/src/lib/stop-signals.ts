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
// `up` exits 0 when it did what it was asked (`shutdownReport`). In the
// foreground it was asked to run until it is stopped: a stop it was asked for
// is a 0, which is what launchd and systemd read (`autostart.ts` never
// registers `--detach`). With `--detach` it was asked to start the stack, then
// hand the terminal back: a stop before the hand-over is a start that did not
// happen, so its exit is 1, and the report says so. Whoever runs `up --detach`
// (`update`, a script, `&&`) reads that code.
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

/**
 * Said by a detached `up` stopped before it handed the terminal back, on
 * standard error and in the launcher log.
 */
export const DETACHED_START_STOPPED_LINE =
  'DETACHED_START_STOPPED: the start was stopped before it handed the terminal back, so Nodal-Agents is not running.';

/** How `up` was asked to run: until it is stopped, or until it hands the terminal back. */
export type UpMode = 'foreground' | 'detached';

/** What a stopping `up` writes, once its database's stop has answered, and how it exits. */
export interface ShutdownReport {
  /** The launcher log's `shutdown-database` detail. */
  log: string;
  /** Standard output, in order: the database's state, then the last line. */
  stdout: { tone: 'gray' | 'yellow' | 'green'; text: string }[];
  /**
   * Standard error: what was left running, and a detached start that did not
   * happen. Empty for a foreground stop that left nothing running.
   */
  stderr: string[];
  /** `up`'s exit code: 0 when it did what it was asked, 1 when it did not. */
  exitCode: 0 | 1;
}

/**
 * What a stopping `up` says, from what the database's stop answered. The last
 * line says what happened: "Stopped. Goodbye!" only when the database is
 * `stopped` or `absent`. Any other answer may leave it running: the last line
 * says so and names the command that stops it, on stdout and on stderr, with
 * the data directory and the pid when it was read.
 *
 * The exit code depends on `mode` alone, never on what the database was left
 * as: what is left is SAID. In the foreground the stop was asked for, so `up`
 * did what it was asked and exits 0 (a supervisor restarts `up` on a non-zero
 * exit, `autostart.ts`). Detached, `up` stops only before it hands the
 * terminal back (it exits right after the hand-over): the start it was asked
 * for did not happen, `DETACHED_START_STOPPED_LINE` says so, and it exits 1.
 */
export function shutdownReport(
  dataDir: string,
  result: StopResult,
  budgetMs: number,
  mode: UpMode,
): ShutdownReport {
  const facts = `state=${result.state} budgetMs=${budgetMs}`;
  const state = describeStopResult(result);
  const settled = result.state === 'stopped' || result.state === 'absent';
  const pid = 'pid' in result && result.pid !== null ? String(result.pid) : 'unread';
  const left = settled
    ? []
    : [`DATABASE_LEFT_RUNNING dataDir=${dataDir} pid=${pid}: ${state} ${DATABASE_LEFT_LINE}`];
  const notStarted = mode === 'detached' ? [DETACHED_START_STOPPED_LINE] : [];
  const stderr = [...left, ...notStarted];
  return {
    log: [facts, ...stderr].join(' '),
    stdout: settled
      ? [
          { tone: 'gray', text: state },
          { tone: 'green', text: STOPPED_LINE },
        ]
      : [
          { tone: 'yellow', text: state },
          { tone: 'yellow', text: DATABASE_LEFT_LINE },
        ],
    stderr,
    exitCode: mode === 'detached' ? 1 : 0,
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
