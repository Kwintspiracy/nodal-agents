#!/usr/bin/env node
// run-recording-exit.mjs — runs a command and writes how it ended into a file,
// for a job that cannot read that exit itself (#1217).
//
// A job that starts its tests under another account (Start-Process
// -Credential) gets no exit code back (measured on CI Windows, run
// 50441519109). This launcher, started under that account in place of the
// command, writes the exit into a file the job reads afterwards, through
// `expect-tests-ran.mjs --exit-code-file <file>`.
//
// The command is started as given, without a shell: no quoting, no expansion,
// and on Windows a `.cmd` (pnpm, npx) is not found; name `node` and a script.
//
// The file always describes THIS launch, never an earlier one on the same
// path: it is written before the command starts, then replaced when the
// command ends. What it holds, one line:
//   started             the command was started and has not ended; still
//                       there afterwards, it was cut (the launcher was killed
//                       or timed out) before it could say how it ended
//   <code>              the command exited with that code (0 is the only success)
//   signal <NAME>       it was ended by a signal
//   error <message>     it could not be started
// Only `0` is green for the reader. The launcher exits with the command's
// code, or 1 when there is none. A file that cannot be written fails loud
// BEFORE the command starts: exit 1, and the command never runs.
//
// A stop asked of the launcher is passed to the command: SIGINT, SIGTERM and
// SIGHUP are sent on to it, the launcher waits for its end, writes how it
// ended (`signal SIGTERM`, or the code it chose to exit with) and exits with
// its code. What cannot be passed on: SIGKILL, which no process can catch.
// A launcher killed that way leaves `started` in the file, which the reader
// takes as red; on POSIX its command is not stopped and runs on, orphaned,
// until it ends by itself or is stopped by whoever killed the launcher.
//
// Usage: node scripts/run-recording-exit.mjs <file> <command> [arguments...]

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [file, command, ...args] = process.argv.slice(2);
if (!file || !command) {
  console.error('Usage: run-recording-exit.mjs <file> <command> [arguments...]');
  process.exit(2);
}

try {
  writeFileSync(file, 'started\n');
} catch (err) {
  console.error(
    `run-recording-exit: ${file} could not be written (${err.code ?? err.message}); ` +
      `${command} was not started`,
  );
  process.exit(1);
}

// windowsHide: a launcher started without a console that starts a console
// program would otherwise open a window for it.
const child = spawn(command, args, { stdio: 'inherit', shell: false, windowsHide: true });
child.on('error', (err) => {
  writeFileSync(file, `error ${err.message}\n`);
  console.error(`run-recording-exit: ${command} could not be started: ${err.message}`);
  process.exit(1);
});
// A stop asked of the launcher is the command's to answer: passed on, never
// acted on here. The launcher stays until the command has ended, so the file
// says how it did.
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(name, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(name);
  });
}
child.on('exit', (code, signal) => {
  writeFileSync(file, code !== null ? `${code}\n` : `signal ${signal}\n`);
  process.exit(code ?? 1);
});
