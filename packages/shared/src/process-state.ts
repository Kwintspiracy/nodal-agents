// process-state.ts — is this process still running? One reading for every
// caller that holds a pid and must not act on a process that is already over
// (#1263).
//
// `process.kill(pid, 0)` alone answers "a process table entry holds this
// number", which is not the same question. On Linux a process that has exited
// keeps its entry until its parent reaps it: a ZOMBIE. It holds no memory, no
// socket, no file, and `kill(pid, 0)` still succeeds on it. Where the parent
// never reaps (a container whose pid 1 is `tail -f /dev/null`, as GitHub's job
// containers are, run 50450827307), a stop that polls `kill(pid, 0)` waits on
// a finished process until its budget runs out.
//
// The answers, and the one rule that does not change: a reading that
// establishes nothing is `unknown` with its reason, never `gone`. A caller that
// collapses it to a boolean (`processNotGone`) keeps it on the side of "not
// gone", the side on which nothing is deleted or reported stopped.
//
//   kill(pid, 0)          Linux /proc/<pid>/stat      answer
//   ESRCH                 (not read)                  gone
//   succeeds or EPERM     state Z or X                gone (exited, not reaped)
//   succeeds or EPERM     any other state             running
//   succeeds or EPERM     unreadable                  unknown
//   any other error       (not read)                  unknown
//
// Off Linux there is no /proc to read, and the answer is kill's: running on
// success or EPERM. On Windows `process.kill(pid, 0)` asks the process object
// for its exit code (libuv `uv_kill`), so a process that has exited reads as
// gone even while a handle keeps its object alive. On macOS a zombie reads as
// running: nothing here asks `ps`, and a postmaster there is reaped by launchd.

import { readFileSync } from 'node:fs';

export type ProcessState =
  | { readonly state: 'running' }
  | { readonly state: 'gone' }
  | { readonly state: 'unknown'; readonly reason: string };

/** The OS questions, injectable so every row of the table runs on every platform. */
export interface ProcessStateProbes {
  readonly platform: NodeJS.Platform;
  /** `process.kill(pid, 0)`: returns when an entry holds the pid, throws otherwise. */
  readonly signalZero: (pid: number) => void;
  /** The text of `/proc/<pid>/stat`; throws when it cannot be read. Linux only. */
  readonly readStat: (pid: number) => string;
}

const realProbes: ProcessStateProbes = {
  platform: process.platform,
  signalZero: (pid) => {
    process.kill(pid, 0);
  },
  readStat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
};

const codeOf = (err: unknown): string =>
  (err as NodeJS.ErrnoException | undefined)?.code ?? String(err);

/**
 * The state letter of a `/proc/<pid>/stat` line, or null when the line is not
 * one. The command name sits between parentheses and may itself hold spaces
 * and parentheses, so the state is read after the LAST `)`.
 */
function statState(stat: string): string | null {
  const end = stat.lastIndexOf(')');
  if (end === -1) return null;
  const state = stat.slice(end + 1).trimStart()[0];
  return state === undefined ? null : state;
}

export function processState(pid: number, probes: ProcessStateProbes = realProbes): ProcessState {
  // 0 and negative numbers name process groups to `kill`, not a process: an
  // answer about them would be an answer to another question.
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError(`not a process id: ${String(pid)}`);
  }
  try {
    probes.signalZero(pid);
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ESRCH') return { state: 'gone' };
    if (code !== 'EPERM') return { state: 'unknown', reason: `kill(${pid}, 0): ${code}` };
  }
  if (probes.platform !== 'linux') return { state: 'running' };
  let stat: string;
  try {
    stat = probes.readStat(pid);
  } catch (err) {
    return { state: 'unknown', reason: `/proc/${pid}/stat: ${codeOf(err)}` };
  }
  const state = statState(stat);
  if (state === null) {
    return { state: 'unknown', reason: `/proc/${pid}/stat: no state in "${stat.slice(0, 80)}"` };
  }
  return state === 'Z' || state === 'X' ? { state: 'gone' } : { state: 'running' };
}

/**
 * Not established as gone: running, or a reading that established nothing.
 * For a caller that must not delete or report stopped what may still run.
 */
export function processNotGone(pid: number, probes?: ProcessStateProbes): boolean {
  return processState(pid, probes).state !== 'gone';
}
