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
// Every signal stops the stack the same way (`shutdown` in `up`), with the
// same budget (`CLUSTER_STOP_BUDGET_MS`, counted from the signal). The closing
// of Windows' console is listened to, with no promise: on the hosted runner
// `up` ended 10 to 31 ms after the close was posted, and in two trials of
// three before any line of its JavaScript ran (run 50451073461). What it has
// no time to stop is stopped by `nodal-agents down`, or swept by the next
// `up`.

import { describeStopResult, type StopResult } from './postgres.ts';
import { logLauncherEvent } from './launcher-log.ts';

/** The signals that stop a foreground `up`, per system. */
export const STOP_SIGNALS = {
  win32: ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'],
  posix: ['SIGINT', 'SIGTERM', 'SIGHUP'],
} as const satisfies Record<'win32' | 'posix', readonly NodeJS.Signals[]>;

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
