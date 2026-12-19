// stop-signals.ts — the signals that stop a foreground `up`, and how long each
// lets the database stop.
//
// What each signal IS comes from libuv, which Node bundles
// (`src/win/signal.c`, `uv__signal_control_handler`, l.116-139 in v1.52.1):
// on Windows, CTRL_C_EVENT is delivered as SIGINT, CTRL_BREAK_EVENT as
// SIGBREAK, and CTRL_CLOSE_EVENT (the console window closed) as SIGHUP, after
// which libuv's handler sleeps forever and Windows ends the process on its own
// clock. On POSIX, SIGHUP is the terminal hanging up, and SIGTERM is what a
// supervisor sends (launchd, systemd).
//
// Every signal stops the stack the same way (`shutdown` in `up`). Only the
// budget differs, and only where the system imposes its own: the closing of
// Windows' console.

import { CLUSTER_STOP_BUDGET_MS, describeStopResult, type StopResult } from './postgres.ts';
import { logLauncherEvent } from './launcher-log.ts';

/** The signals that stop a foreground `up`, per system. */
export const STOP_SIGNALS = {
  win32: ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'],
  posix: ['SIGINT', 'SIGTERM', 'SIGHUP'],
} as const satisfies Record<'win32' | 'posix', readonly NodeJS.Signals[]>;

/**
 * How long after `signal` the database's stop must be over. `up` counts it
 * from the signal's instant: the stop gets what remains once the runner and
 * the web are down. The closing of Windows' console is the one signal with
 * its own bound (`CONSOLE_CLOSE_STOP_BUDGET_MS`); every other gets the stop's
 * ordinary budget.
 */
export function stopBudgetFor(signal: NodeJS.Signals, platform: NodeJS.Platform): number {
  if (platform === 'win32' && signal === 'SIGHUP') return CONSOLE_CLOSE_STOP_BUDGET_MS;
  return CLUSTER_STOP_BUDGET_MS;
}

/**
 * What a stopping `up` says about its database. It exits 0 whatever the stop
 * found (a supervisor restarts `up` on a non-zero exit, `autostart.ts`), so a
 * database that may be left running is SAID: on stderr and in the launcher log,
 * with its data directory, its pid when it was read, and the command that
 * stops it. A stopped or absent database is only logged.
 */
export function reportShutdownDatabase(
  dataDir: string,
  result: StopResult,
  budgetMs: number,
  out: {
    stderr: (line: string) => void;
    log: (detail: string) => void;
  } = {
    stderr: (line) => process.stderr.write(`${line}\n`),
    log: (detail) => logLauncherEvent('shutdown-database', detail),
  },
): void {
  const facts = `state=${result.state} budgetMs=${budgetMs}`;
  if (result.state === 'stopped' || result.state === 'absent') {
    out.log(facts);
    return;
  }
  const pid = result.pid === null ? 'unread' : String(result.pid);
  const left =
    `DATABASE_LEFT_RUNNING dataDir=${dataDir} pid=${pid}: ` +
    `${describeStopResult(result)} Run \`nodal-agents down\` to stop it.`;
  out.stderr(left);
  out.log(`${facts} ${left}`);
}

/**
 * The bound on the database's stop when Windows' console closes.
 * PROVISIONAL: set by the measurement run on the real foreground `up` (to be
 * cited here with its numbers before this ships).
 */
export const CONSOLE_CLOSE_STOP_BUDGET_MS = CLUSTER_STOP_BUDGET_MS;
