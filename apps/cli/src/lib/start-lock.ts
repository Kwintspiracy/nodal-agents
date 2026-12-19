// start-lock.ts — one start at a time, per Nodal folder.
//
// `up` reads config.json, decides, and writes it back: a default config on a
// first run, rotated ports, the database password before the cluster exists.
// Nothing made those read-modify-write cycles exclusive. Two `up` started
// together (a startup entry and a double click, an `update` restart and a
// hand-typed `up`) both read a config.json with no password, both minted one,
// and the one written last was not the one the cluster was born with: every
// later start was refused by the database (review of #1251, pass 1). The
// "already running" probe (already-running.ts) cannot stop that: it observes,
// it does not exclude, and it only recognises a stack whose runner already
// answers.
//
// So the CLI commands that write config.json from what they read (`up`,
// `init`) take this lock first, and hold it until what they wrote is settled:
// they are ordered among themselves (`reset` takes it too, since it moves the
// whole folder aside). The dashboard writes config.json as well, and does not
// take this lock: the order between those writers is not this lock's, it is
// #1217's. The loser stops at once
// with a named error that says who holds it and which folder. It waits for
// nothing and writes nothing in the folder.
//
// Before the lock, and only that: the folder is created when it is missing
// and made private, or the start is refused (`makeNodalHomePrivate`). Nothing
// IN the folder is read before it is known to be private: a lock found in a
// folder other accounts can write is something someone else wrote, and the
// person would read START_LOCK_HELD instead of the real cause (#1217, review).
// Setting the permissions writes nothing in the folder, and two starts setting
// the same ones at once end with the same result. The registry entry, the
// sub-folders and every file come after, under the lock.
//
// That check is a step the command SAYS, before it begins: on Windows it is a
// PowerShell call, about 0.2 s at rest, bounded at 120 s on a loaded machine
// (packages/shared/src/private-folder.ts), and before #1217 nothing waited
// there. A plain line and not a spinner: the reading is synchronous, a spinner
// would not turn while it runs.
//
// The lock itself is the one every Nodal program uses when it needs to know
// who holds a lock (packages/shared/src/owned-lock.ts): a file created
// exclusively, naming its holder by pid and the mark the OS gave that process
// at its creation, compared by equality and never derived from the wall clock
// (review of #1251, pass 2). A holder that died without releasing it (a hard
// kill, a power cut) is taken over only on a proof; a live pid whose mark
// cannot be read is never taken over (invariant #4); the takeover is itself
// exclusive. This file adds what is particular to the start: where the lock
// lives, that it is held for minutes (asynchronous form, no waiting: the loser
// stops at once), and what a refused start says.

import { dirname, join } from 'node:path';
import {
  OwnedLockError,
  takeOwnedLock,
  type LockHolder,
  type LockProbes,
} from '@nodal-agents/shared/owned-lock';
import chalk from 'chalk';
import { makeNodalHomePrivate } from '@nodal-agents/shared/nodal-instances';
import { nodalHome } from '@nodal-agents/shared/nodal-home';

/** The lock's file name, in the Nodal folder. */
export const START_LOCK_FILE = 'start.lock';

export type StartLockCode =
  | 'START_LOCK_HELD'
  | 'START_LOCK_UNCONFIRMED'
  | 'START_LOCK_UNREADABLE'
  | 'START_LOCK_FAILED';

/** The start could not take the lock. It wrote nothing in the Nodal folder. */
export class StartLockError extends Error {
  constructor(
    readonly code: StartLockCode,
    message: string,
    readonly holder: LockHolder | null,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'StartLockError';
  }
}

export interface StartLock {
  /** The lock's file. */
  readonly path: string;
  /** A holder found dead and taken over on the way in, to be said by the caller. */
  readonly tookOver: LockHolder | null;
  /** Remove the file if it is still ours. Idempotent, synchronous (it also runs at exit). */
  release(): void;
}

/**
 * The folders this process has already said it checks: the line is said once
 * per process and folder, and recorded before the check runs. In the CLI one
 * process runs one command. A caller that catches a refusal and runs another
 * command in the same process gets the check again, but not its line.
 */
const saidChecking = new Set<string>();

/** Test-only: a new command in the same process (a test file runs several). */
export function _forgetSaidCheckingForTests(): void {
  saidChecking.clear();
}

/** Where a step line is said: the command's stdout, or its stderr. */
export interface StepOutput {
  write(text: string): unknown;
}

/**
 * Check the Nodal folder: said as a step (once per process and folder, see
 * `saidChecking`), then the folder created and made private, or refused
 * (`NodalHomeNotPrivateError`). Returns the folder.
 *
 * The step is said on `out`, stdout by default. A command whose stdout is a
 * document (`--json`) says its step lines on stderr and passes
 * `process.stderr`: its stdout stays that one document.
 *
 * The rule: a command that starts Nodal, installs its start or what it runs,
 * or writes its configuration calls it before anything in the Nodal folder is
 * read or written, and before any question: `up`, `init`, `reset`,
 * `service install` and `renderer install`. The last one checks the Nodal
 * folder even when NODALAI_RENDERER_DIR puts the renderer elsewhere; a
 * renderer folder chosen elsewhere is not checked by Nodal. It is not always
 * their very first step: `up` looks for
 * the database's programs first, and places what they need beside them, in
 * the package, not in the folder; `reset` looks whether the folder exists at
 * all, before the check creates it.
 *
 * Other commands read the folder without it: `down`, `service uninstall` and
 * `service status` must still stop or remove an install that a start would
 * refuse; `logs`, `open`, `mcp serve`, `checkpoints` and `renderer status`
 * read it. The runner and the dashboard open the folder themselves
 * (`openNodalHome`).
 *
 * A command that reads the folder before it takes the start lock (`init`
 * reads the config, then asks its questions, then writes under the lock)
 * calls it first; the start lock calls it again, which neither reads the
 * folder again (private-folder.ts keeps it once per process) nor says the
 * line again.
 */
export function checkNodalFolder(
  env: Readonly<Record<string, string | undefined>>,
  out: StepOutput = process.stdout,
): string {
  const home = nodalHome(env);
  if (!saidChecking.has(home)) {
    saidChecking.add(home);
    out.write(chalk.gray(`  Checking that the Nodal folder ${home} is private…\n`));
  }
  return makeNodalHomePrivate(env).dir;
}

/**
 * Take the start lock of a Nodal folder, or throw `StartLockError`. The
 * folder is the one `env` names (NODALAI_HOME, or the default); it is made
 * private first, and a folder that cannot be throws `NodalHomeNotPrivateError`
 * with no lock read or taken.
 *
 * Released by `release()`, and at process exit whatever the path to it
 * (`process.exit`, an error reaching the top, a signal handled by an exit
 * hook). A process killed outright cannot release it: the next start finds
 * it dead and takes it over.
 */
export async function acquireStartLock(
  command: string,
  opts: { env?: Readonly<Record<string, string | undefined>>; probes?: LockProbes } = {},
): Promise<StartLock> {
  const dir = checkNodalFolder(opts.env ?? process.env);
  const path = join(dir, START_LOCK_FILE);
  try {
    const lock = await takeOwnedLock(path, {
      purpose: `nodal-agents ${command}`,
      ...(opts.probes ? { probes: opts.probes } : {}),
    });
    return { path, tookOver: lock.tookOver, release: lock.release };
  } catch (err) {
    if (!(err instanceof OwnedLockError)) throw err;
    throw startRefused(err);
  }
}

/** What a refused start says: the lock's own reason, what it did not do, and what to do. */
function startRefused(err: OwnedLockError): StartLockError {
  const nothingWritten = `This command wrote nothing in ${dirname(err.path)}.`;
  const code = `START_${err.code}` as StartLockCode;
  if (err.code === 'LOCK_HELD' && err.holder !== null) {
    const h = err.holder;
    return new StartLockError(
      code,
      `another \`${h.purpose}\` (pid ${h.pid}, since ${h.since}) is starting or writing ` +
        `the Nodal folder ${dirname(err.path)}. ${nothingWritten} ` +
        'Run again once it has finished, or stop it first.',
      h,
      { cause: err },
    );
  }
  return new StartLockError(code, `${err.detail} ${nothingWritten}`, err.holder, { cause: err });
}
