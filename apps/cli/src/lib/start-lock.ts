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
// So every command that writes config.json from what it read takes this lock
// first, and holds it until what it wrote is settled. The loser stops at once
// with a named error that says who holds it and which folder. It waits for
// nothing and writes nothing in the folder: the only thing done before the
// lock is creating the folder itself, when it is missing, since the lock lives
// in it.
//
// The lock is a FILE created exclusively (`createFileExclusive`, shared with
// the web's project files), holding who took it: pid, the mark the OS gave
// that process at its creation (process-birth.ts), a random nonce. A holder
// that died without releasing it (a hard kill, a power cut) leaves the file
// behind. It is taken over only when the holder is PROVEN gone: its pid no
// longer runs, or the pid now carries another birth mark (a recycled pid). The
// marks are compared by equality, with no tolerance: they come from the OS's
// own record of the creation, not from the wall clock, so setting the clock
// does not make a live holder look like another process (review of #1251, pass
// 2). A pid alone proves nothing, so a live pid whose mark cannot be read is
// never taken over: the start stops and names the file (invariant #4).
//
// Taking over is itself exclusive. The right to remove a dead holder's file is
// a lock of its own, keyed by that holder's nonce, taken with the same rule. Of
// two starts that both find the same dead holder, one removes it and the other
// stops on that second lock. Without it, the slower one could remove the file
// the faster one had just created.

import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createFileExclusive } from '@nodal-agents/shared/exclusive-create';
import { CONFIG_DIR } from './config.ts';
import { isPidRunning } from './postgres.ts';
import { processBirthMark } from './process-birth.ts';

/** The lock's file name, in the Nodal folder. */
export const START_LOCK_FILE = 'start.lock';

/** Who holds the lock, as written in the file. */
const HolderSchema = z.object({
  pid: z.number().int().positive(),
  /** The OS's mark of the holder's creation (process-birth.ts). Null where it could not be read. */
  birth: z.string().min(1).nullable(),
  nonce: z.string().min(8),
  /** The command that took it: `up`, `init`. */
  command: z.string(),
  /** ISO instant the lock was taken. */
  since: z.string(),
});
export type StartLockHolder = z.infer<typeof HolderSchema>;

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
    readonly holder: StartLockHolder | null,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'StartLockError';
  }
}

/** What every refusal says it did not do, naming the folder. */
function nothingWritten(path: string): string {
  return `This command wrote nothing in ${dirname(path)}.`;
}

/**
 * A file-system failure on the lock's own files (EPERM, EBUSY, a volume with
 * no hard links, a folder that vanished): named, with the file and the cause,
 * never a bare system error and never retried.
 */
function lockFailed(path: string, doing: string, err: unknown): StartLockError {
  const e = err as NodeJS.ErrnoException;
  const why = e.code !== undefined ? `${e.code}: ${e.message}` : String(err);
  return new StartLockError(
    'START_LOCK_FAILED',
    `${path} could not be ${doing} (${why}). ${nothingWritten(path)}`,
    null,
    { cause: err },
  );
}

/** The two OS questions asked about a holder, injectable for the tests. */
export interface HolderProbes {
  /** False only when the OS says no process has this pid (ESRCH). */
  isRunning(pid: number): boolean;
  /** The OS's mark of the process's creation, or null when it cannot be read. */
  birthMark(pid: number): Promise<string | null>;
}

export const systemProbes: HolderProbes = {
  isRunning: (pid) => isPidRunning(pid),
  birthMark: (pid) => processBirthMark(pid),
};

export type HolderVerdict =
  | { state: 'alive' }
  | { state: 'gone'; reason: string }
  | { state: 'unknown'; reason: string };

/**
 * Is the holder written in the lock still the process that took it?
 *
 * `gone` is the only verdict that licenses a takeover, and it needs a proof:
 * the pid runs no more, or it now carries another birth mark. Anything
 * unreadable is `unknown`, never `gone`.
 */
export function judgeHolder(
  holder: StartLockHolder,
  live: { running: boolean; birth: string | null },
): HolderVerdict {
  if (!live.running) return { state: 'gone', reason: `pid ${holder.pid} is no longer running` };
  if (holder.birth === null) {
    return {
      state: 'unknown',
      reason: `pid ${holder.pid} is running, and its creation was not recorded`,
    };
  }
  if (live.birth === null) {
    return {
      state: 'unknown',
      reason: `pid ${holder.pid} is running, and its creation cannot be read`,
    };
  }
  if (live.birth !== holder.birth) {
    return {
      state: 'gone',
      reason:
        `pid ${holder.pid} now belongs to another process (created ${live.birth}, ` +
        `not ${holder.birth})`,
    };
  }
  return { state: 'alive' };
}

export interface StartLock {
  /** The lock's file. */
  readonly path: string;
  /** A holder found dead and taken over on the way in, to be said by the caller. */
  readonly tookOver: StartLockHolder | null;
  /** Remove the file if it is still ours. Idempotent, synchronous (it also runs at exit). */
  release(): void;
}

/**
 * Take the start lock of a Nodal folder, or throw `StartLockError`.
 *
 * Released by `release()`, and at process exit whatever the path to it
 * (`process.exit`, an error reaching the top, a signal handled by an exit
 * hook). A process killed outright cannot release it: the next start finds
 * it dead and takes it over.
 */
export async function acquireStartLock(
  command: string,
  opts: { dir?: string; probes?: HolderProbes } = {},
): Promise<StartLock> {
  const probes = opts.probes ?? systemProbes;
  const path = join(opts.dir ?? CONFIG_DIR, START_LOCK_FILE);
  const me: StartLockHolder = {
    pid: process.pid,
    birth: await probes.birthMark(process.pid),
    nonce: randomBytes(16).toString('hex'),
    command,
    since: new Date().toISOString(),
  };
  const tookOver = await take(path, me, probes);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      removeIfHolder(path, me.nonce);
    } catch (err) {
      // Never thrown: release also runs inside the exit hook. Said instead,
      // with what follows from it — the file stays, naming a process that is
      // about to end, and the next start takes it over as a dead holder's.
      process.stderr.write(
        `START_LOCK_NOT_RELEASED ${path}: ${(err as Error).message} ` +
          '(the next start takes it over once this process has ended)\n',
      );
    }
  };
  process.on('exit', release);
  return { path, tookOver, release };
}

/**
 * Create `path` holding `me`. On a file already there: stop when its holder is
 * alive or cannot be judged; take it over when its holder is gone. Returns the
 * holder taken over, if any.
 */
async function take(
  path: string,
  me: StartLockHolder,
  probes: HolderProbes,
): Promise<StartLockHolder | null> {
  let tookOver: StartLockHolder | null = null;
  // Three rounds cover every interleaving that ends well: the holder released
  // between our attempt and our read, or a takeover done and the file created
  // again by somebody faster (who is then alive, and stops us next round).
  for (let round = 0; round < 3; round++) {
    try {
      await createFileExclusive(path, JSON.stringify(me));
      return tookOver;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw lockFailed(path, 'created', err);
    }
    const holder = readHolder(path);
    if (holder === null) continue; // released in between: try again
    const running = probes.isRunning(holder.pid);
    const verdict = judgeHolder(holder, {
      running,
      birth: running ? await probes.birthMark(holder.pid) : null,
    });
    if (verdict.state === 'alive') {
      throw new StartLockError(
        'START_LOCK_HELD',
        `another \`nodal-agents ${holder.command}\` (pid ${holder.pid}, since ${holder.since}) ` +
          `is starting or writing the Nodal folder ${dirname(path)}. ${nothingWritten(path)} ` +
          `Run again once it has finished, or stop it first.`,
        holder,
      );
    }
    if (verdict.state === 'unknown') {
      throw new StartLockError(
        'START_LOCK_UNCONFIRMED',
        `${path} was taken by \`nodal-agents ${holder.command}\` (since ${holder.since}): ` +
          `${verdict.reason}, so it cannot be told apart from a start still in progress. ` +
          `${nothingWritten(path)} If no nodal-agents command is running, delete that file.`,
        holder,
      );
    }
    // Gone. The right to remove ITS file is exclusive, keyed by its nonce.
    const takeover = `${path}.takeover-${holder.nonce}`;
    await take(takeover, me, probes);
    try {
      // Read again under that lock: the file may already be a newer holder's.
      if (readHolder(path)?.nonce === holder.nonce) {
        try {
          unlinkQuiet(path);
        } catch (err) {
          throw lockFailed(path, 'taken over from a holder that has ended', err);
        }
        tookOver = holder;
      }
    } finally {
      removeIfHolder(takeover, me.nonce);
    }
  }
  throw new StartLockError(
    'START_LOCK_HELD',
    `${path} kept changing hands while this start tried to take it. ${nothingWritten(path)} ` +
      `Another nodal-agents command is starting: run again once it has finished.`,
    null,
  );
}

/** The holder written in `path`; null when there is no file. Throws when it cannot be read. */
export function readHolder(path: string): StartLockHolder | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StartLockError(
      'START_LOCK_UNREADABLE',
      `${path} cannot be read (${(err as Error).message}). ${nothingWritten(path)}`,
      null,
      { cause: err },
    );
  }
  try {
    return HolderSchema.parse(JSON.parse(raw));
  } catch {
    throw new StartLockError(
      'START_LOCK_UNREADABLE',
      `${path} does not say who holds it. ${nothingWritten(path)} ` +
        `If no nodal-agents command is running, delete that file.`,
      null,
    );
  }
}

function removeIfHolder(path: string, nonce: string): void {
  let holder: StartLockHolder | null;
  try {
    holder = readHolder(path);
  } catch {
    return; // not ours to judge, and never ours to delete
  }
  if (holder?.nonce === nonce) unlinkQuiet(path);
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
