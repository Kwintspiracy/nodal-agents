// foreground-stop.ts — what `up` in the foreground does when it is stopped
// (Ctrl+C, SIGTERM, a service that died): everything it started is asked to
// stop, in reverse order, whatever the record of the processes says.
//
// The record (`processes.json`) is read first, to find the workers a service
// left behind, and cleared last. Neither may cut the teardown short: a record
// that cannot be read is said, and what this process holds is still stopped,
// database included; a record that cannot be cleared is said, on stderr and in
// the launcher's log, with what this stop established and nothing more: Nodal
// asked what this process started to stop, the record was not cleared and
// still lists the processes of this run (its path), and what to do. It does
// not say that anything is stopped: the runner and the dashboard are stopped
// by `stopHeld`, whose result is not read (up.ts: `Promise.allSettled`); a
// record that could not be read was not swept, and the sweep leaves alone a
// process it cannot confirm.
//
// THE EXIT CODE IS 0 on that path too, and the reason is the supervisors. The
// starts Nodal installs restart `up` when it exits with a failure (systemd
// `Restart=on-failure`, launchd `KeepAlive` / `SuccessfulExit`, autostart.ts):
// a 1 here, after a stop that was asked for, would start the stack again ten
// seconds later, and the next start would likely meet the same folder it could
// not write. The code says what the supervisor
// needs to know, "stopped as asked"; what went wrong is said where a person
// reads it, under a supervisor too: stderr and the launcher's log.

import chalk from 'chalk';
import type { ProcessRecord } from './processes.ts';

export interface ForegroundStopSteps {
  /** The children the record lists. Throws when the record is unusable. */
  readonly readRecorded: () => ProcessRecord[];
  /** Stop the runner and the dashboard this process started. */
  readonly stopHeld: () => Promise<void>;
  /** Stop what the record lists and the tree walk no longer reached. */
  readonly sweep: (recorded: ProcessRecord[]) => Promise<readonly unknown[]>;
  /** Stop the database, gracefully. */
  readonly stopDatabase: () => Promise<void>;
  /** Clear the record. Throws when it cannot be written. */
  readonly clearRecord: () => void;
  /** Write one line in the launcher's log (never throws). */
  readonly logEvent: (detail: string) => void;
  /** Where the record is, for the sentence that says it was not cleared. */
  readonly recordPath: string;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stop everything, in reverse order of start. Returns the exit code: 0, see the header. */
export async function stopForeground(steps: ForegroundStopSteps): Promise<0> {
  // Read the tree BEFORE killing: the record is cleared at the end, and on
  // Ctrl+C the live parent/child links are already collapsing.
  let recorded: ProcessRecord[] = [];
  try {
    recorded = steps.readRecorded();
  } catch (err) {
    console.error(chalk.red(`  ${messageOf(err)}`));
  }
  await steps.stopHeld();
  // Whatever the tree walk could no longer reach — in dev that is the Next
  // server behind the `next dev` launcher, which outlives its own parent.
  const swept = await steps.sweep(recorded);
  if (swept.length > 0) {
    console.log(chalk.gray(`  Also stopped ${swept.length} background worker(s) they had left`));
  }
  // Graceful, always: pg.stop() runs `pg_ctl stop -m fast`, which releases the
  // Win32 shared-memory section. A hard kill here would leak it.
  await steps.stopDatabase();
  try {
    steps.clearRecord();
  } catch (err) {
    const next =
      `Nodal asked what this process started to stop, but ${steps.recordPath} still lists the ` +
      'processes of this run. Delete it once none of them is running.';
    console.error(chalk.red(`  ${messageOf(err)}`));
    console.error(chalk.yellow(`  The record of the processes was not cleared. ${next}`));
    steps.logEvent(`the record of the processes was not cleared: ${messageOf(err)} ${next}`);
    return 0;
  }
  console.log(chalk.green('  Stopped. Goodbye!'));
  return 0;
}
