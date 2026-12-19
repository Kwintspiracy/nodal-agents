// run-command.ts — how every command of the CLI runs (index.ts): its error
// said and its exit non-zero, and a command that cannot finish never ending
// the process with 0 (issue #1281).
//
// The entry point does not await its commands (`program.parse`). A command
// that awaits something that can no longer happen (a promise nothing will
// settle) leaves nothing in the event loop, and Node then ends the process
// normally, with `process.exitCode`: 0, and not a line. Just before, Node
// emits 'beforeExit' (its `process` documentation): the loop is empty and
// nothing is scheduled; an explicit `process.exit()` does not emit it.
// Measured on Node 26.4: an async function awaiting a promise nothing settles,
// not awaited by its caller, gets 'beforeExit' with code 0, then the process
// ends with 0. So a 'beforeExit' while a command has not settled means exactly
// that: it can never finish. Seen twice on `up` when its
// database was stopped under it (a close of the driver that waited for a
// server that was gone: packages/db/src/connection-end.ts).
//
// Why not `await program.parseAsync()` at the top of the module: Node ends a
// never-settled top-level await with code 13 and a warning ("Detected
// unsettled top-level await at file:///…") that names a line of the entry
// point, never the command (measured on Node 26.4).

import chalk from 'chalk';

/** What `runCommand` needs of the process: its exit, and the event that says the loop is empty. */
export interface CommandProcess {
  exitCode?: number | string | null | undefined;
  exit(code: number): never;
  on(event: 'beforeExit', listener: () => void): unknown;
  off(event: 'beforeExit', listener: () => void): unknown;
}

/** The line said for a command that cannot finish, after `Error:`. */
export function unfinishedCommandLine(name: string): string {
  return (
    `nodal-agents ${name} did not finish: it was waiting for something that can no longer ` +
    'happen, and nothing else was left to run.'
  );
}

/**
 * Run the command `name`. What `body` returns, when it is a number, becomes the
 * exit code; an error it throws is said (`Error: <message>`) and ends the
 * process with 1. Until `body` settles, an empty event loop is said
 * (`unfinishedCommandLine`) and the exit code is 1.
 */
export async function runCommand(
  name: string,
  body: () => Promise<number | void>,
  proc: CommandProcess = process,
): Promise<void> {
  const unfinished = (): void => {
    // Said once: the write itself can hold the loop, and 'beforeExit' is
    // emitted again once it is done.
    proc.off('beforeExit', unfinished);
    console.error(chalk.red('Error:'), unfinishedCommandLine(name));
    proc.exitCode = 1;
  };
  proc.on('beforeExit', unfinished);
  try {
    const code = await body();
    if (typeof code === 'number') proc.exitCode = code;
  } catch (err) {
    console.error(chalk.red('Error:'), err instanceof Error ? err.message : String(err));
    proc.exit(1);
  } finally {
    proc.off('beforeExit', unfinished);
  }
}
