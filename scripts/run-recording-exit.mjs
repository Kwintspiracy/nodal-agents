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
// What the file holds, one line:
//   <code>              the command exited with that code (0 is the only success)
//   signal <NAME>       it was ended by a signal
//   error <message>     it could not be started
// The launcher exits with the command's code, or 1 when there is none. If the
// file cannot be written, it fails loud, and the reader finds no file: red.
//
// Usage: node scripts/run-recording-exit.mjs <file> <command> [arguments...]

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [file, command, ...args] = process.argv.slice(2);
if (!file || !command) {
  console.error('Usage: run-recording-exit.mjs <file> <command> [arguments...]');
  process.exit(2);
}

const child = spawn(command, args, { stdio: 'inherit', shell: false });
child.on('error', (err) => {
  writeFileSync(file, `error ${err.message}\n`);
  console.error(`run-recording-exit: ${command} could not be started: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  writeFileSync(file, code !== null ? `${code}\n` : `signal ${signal}\n`);
  process.exit(code ?? 1);
});
