// foreground-stop.ts — what `up` in the foreground does when it is stopped
// (Ctrl+C, SIGTERM, a service that died): everything it started is stopped,
// in reverse order, whatever the record of the processes says.
//
// The record (`processes.json`) is read first, to find the workers a service
// left behind, and cleared last. Neither may cut the teardown short: a record
// that cannot be read is said, and what this process holds is still stopped,
// database included; a record that cannot be written is said, and the exit
// code is 1, because the next `up` or `down` will read the old one.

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
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stop everything, in reverse order of start. Returns the exit code. */
export async function stopForeground(steps: ForegroundStopSteps): Promise<0 | 1> {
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
    console.error(chalk.red(`  ${messageOf(err)}`));
    console.log(chalk.yellow('  Stopped, but the record of the processes was not cleared.'));
    return 1;
  }
  console.log(chalk.green('  Stopped. Goodbye!'));
  return 0;
}
