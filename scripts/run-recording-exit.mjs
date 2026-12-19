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
// Once the launcher has written the file, it describes THIS launch, never an
// earlier one on the same path: it is written before the command starts, then
// replaced when the command ends. Until the launcher opens it for writing,
// what an earlier launch left there is still there (see "An earlier file",
// below). What it holds, one line:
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
// A write that fails. Each write is Node's `writeFileSync`, which opens the
// file truncating it, then writes (read in Node 24's lib/fs.js and
// src/node_file.cc; not measured). So it fails in one of two ways:
//   · the file cannot be OPENED for writing: it keeps what it said. Measured
//     on Windows for a file an earlier launch left: read-only gives EPERM,
//     held open by another program without sharing it for writing gives
//     EBUSY;
//   · it was opened and the write failed (a full disk, for example): it is
//     left empty or cut, which is no longer what anyone wrote. Read, not
//     measured.
// The first write (`started`) failing: exit 1, said, the command never runs.
// A last write (the code, `signal`, `error`) failing is an exception nobody
// catches: the launcher exits 1 (Node's exit code for it, read in its
// documentation), and the file says `started` (not opened) or is empty or
// cut (opened). The reader takes `started`, an empty file and a cut line as
// red, except `0\n` cut to `0`, which reads green and is what the command
// did: a write starts at the beginning, so a cut is a start of the line.
//
// An earlier file. Whenever the launcher ends before it has opened the file
// for writing, the file of an earlier launch on the same path is still there,
// a `0` included. For example: Node could not load this script; a stop received
// before the launcher's first lines (below); a usage error (no command: exit
// 2, nothing written); a file that exists but cannot be opened for writing
// (above). The launcher cannot warn anyone: the job it exists for cannot read
// its exit code, and goes on to the check. The caller answers every such case
// the same way: it gives the launcher a path nobody has written, or removes
// the file before the launch and stops if it cannot.
//
// A stop asked of the launcher is its command's to answer. The launcher
// listens for SIGINT, SIGTERM and SIGHUP from its first lines, before the file
// is written and the command started. From then on a stop that reaches it as
// a signal (which ones, by system, below) never ends it before its command:
// it waits for the command's end, writes how it ended (`signal SIGTERM`, or
// the code it chose to exit with) and exits with its code. It adds no delay
// of its own: a command that ignores the stop keeps the launcher waiting as
// long as it runs, and ending it is up to whoever asked for the stop, by
// asking again or by SIGKILL (below). A stop received before those first
// lines ends the launcher by Node's default action, before anything: the
// command never runs and the file is not touched ("An earlier file",
// above).
//
// What reaches the launcher, and what it does with it, differs by system:
//   · POSIX: the three signals, whatever sends them (a terminal, `kill`, a
//     job runner). The launcher sends the same signal on to the command,
//     which answers it as it would have answered the launcher.
//   · Windows: only what a console sends, and the launcher sends nothing on.
//     Node's documentation of signal events says that SIGINT comes from the
//     terminal's Ctrl+C, that SIGHUP is generated when the console window is
//     closed (and Windows ends the process about 10 seconds later, whatever
//     it listens for), and that SIGTERM is not supported on Windows: it can
//     be listened for, it never arrives. A console's Ctrl+C or close reaches
//     every program of the console, the command included, so there is
//     nothing to send on; and `kill()` there would not be a signal (below).
//     One stop reaches the launcher alone: a console stop that comes after
//     its first lines but before its command exists. The launcher does not
//     end, and the command, which never got that stop, runs to its own end,
//     which the file says; a second stop reaches both.
//     (Read in Node's documentation; not measured: it needs a console.)
//   · Windows, from another process: `subprocess.kill()` and `process.kill()`
//     are not signals there. Node 24's documentation of `subprocess.kill()`
//     says: "'SIGKILL', 'SIGTERM', 'SIGINT' and 'SIGQUIT' terminate the
//     process forcefully and abruptly (similar to 'SIGKILL'); any other signal
//     whose name is known on Windows (such as 'SIGHUP') does the same." No
//     handler runs: the launcher is cut like by SIGKILL, below. Measured with
//     Node 26 and on the Windows runner (Node 24), for the three names it
//     listens for: each `kill()` returns true and ends it; the end is
//     reported as SIGINT and SIGTERM by their names, and as SIGKILL for
//     SIGHUP (scripts/tests/expect-tests-ran.test.mjs).
// What cannot be handled at all: SIGKILL, which no process can catch. A
// launcher killed that way leaves `started` in the file, which the reader
// takes as red; on POSIX its command is not stopped and runs on, orphaned,
// until it ends by itself or is stopped by whoever killed the launcher; on
// Windows it ends with the launcher (measured: the libuv job object).
//
// Usage: node scripts/run-recording-exit.mjs <file> <command> [arguments...]

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [file, command, ...args] = process.argv.slice(2);
if (!file || !command) {
  console.error('Usage: run-recording-exit.mjs <file> <command> [arguments...]');
  process.exit(2);
}

// A stop asked of the launcher is the command's to answer. The handlers are
// installed before anything is written or started: from here on there is no
// instant where the command exists and a stop would end the launcher by
// Node's default action. A handler runs on a later turn of the loop, after the
// synchronous start below, so `child` is set when it does. It keeps the
// launcher alive until the command has ended, so the file says how it did. On
// POSIX it sends the signal on; on Windows the command already got what the
// console sent, and `kill` would terminate it (header).
let child;
const passesSignals = process.platform !== 'win32';
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(name, () => {
    if (passesSignals && child.exitCode === null && child.signalCode === null) child.kill(name);
  });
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
child = spawn(command, args, { stdio: 'inherit', shell: false, windowsHide: true });
child.on('error', (err) => {
  writeFileSync(file, `error ${err.message}\n`);
  console.error(`run-recording-exit: ${command} could not be started: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  writeFileSync(file, code !== null ? `${code}\n` : `signal ${signal}\n`);
  process.exit(code ?? 1);
});
