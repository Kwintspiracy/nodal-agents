// owned-lock.ts — a lock file whose holder is known, for every Nodal program
// that needs one. Its only user at this head is the CLI's start lock (one `up`
// at a time per Nodal folder, held for minutes). It is also meant for a short
// lock around a read-modify-write of a state file, to be taken by the CLI and
// the dashboard alike (held for milliseconds; #1217).
//
// Both ask the same question when they find the lock taken: is its holder
// still at work, or did it die without releasing it? There is one answer in
// the repository, here (invariant #11).
//
// THE LOCK. A file created exclusively (`createFileExclusiveSync`: a hard
// link, never follows a planted link), holding who took it: pid, the mark the
// OS gave that process when it created it, a random nonce, what it is for, and
// since when. Released by removing it, only when it still holds our nonce.
//
// THE HOLDER'S IDENTITY. A pid names a process only while it lives: once it
// ends, the OS hands the number to the next one. So a holder is its pid AND
// its birth mark, compared by EQUALITY, with no tolerance. A mark is the OS's
// own record of the creation, never derived from the wall clock: setting the
// clock does not make a live holder look like another process (review of
// #1251, pass 2).
//
//   Linux    `/proc/<pid>/stat` field 22, `starttime`: clock ticks since boot,
//            counted by the kernel; with the boot id
//            (`/proc/sys/kernel/random/boot_id`), since the count restarts at
//            every boot.
//   Windows  the creation time the kernel stores with the process (FILETIME,
//            100 ns since 1601, UTC), read through .NET's `Process.StartTime`
//            and turned back to that FILETIME in the same call. Node has no API
//            for it and `wmic` is gone from current Windows, so it costs one
//            PowerShell run: measured 150 to 200 ms (see `ownBirthMark`).
//   macOS    `p_starttime`, recorded in the process structure at fork, read
//            through `ps -o lstart=` in the C locale and UTC, to the second.
//            Two processes given the same pid within one second would share a
//            mark; pids are handed out in increasing order up to 99999 before
//            they wrap, and the error would read as "alive", the side that
//            stops rather than takes over.
//
// TAKING OVER. Only on a PROOF that the holder is gone: its pid runs no more
// (ESRCH), or it now carries another birth mark (a recycled pid). A live pid
// whose mark cannot be read is never taken over (LOCK_UNCONFIRMED, naming the
// file: invariant #4). Taking over is itself exclusive: the right to remove a
// dead holder's file is a lock of its own, keyed by that holder's nonce and
// judged by the same rule. Of two processes that find the same dead holder,
// one removes it and the other is told the lock is held.
//
// SYNCHRONOUS OR NOT. Both forms run the same steps (`attempt` below):
//   - `takeOwnedLock` is ASYNCHRONOUS: the marks are read by child processes
//     it awaits, and a bounded wait (`waitMs`) sleeps on timers. For callers
//     that can await: the CLI's start lock.
//   - `takeOwnedLockSync` is SYNCHRONOUS from end to end: the marks are read by
//     child processes it blocks on, and a bounded wait blocks the thread. For
//     a short lock around a synchronous write. It blocks for a PowerShell run
//     (Windows) or a `ps` run (macOS) only the first time in a process (its
//     own mark, kept: `ownBirthMarkSync`) and when it finds the lock held (the
//     holder's mark); on Linux every reading is a file read.
//   - `release()` is synchronous in both: it also runs at process exit.

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { retryTransientHold } from './rename-with-retry';
import { z } from 'zod';
import { createFileExclusiveSync } from './exclusive-create';

// ─── Birth marks ──────────────────────────────────────────────────────────────

/** The longest one reading of a birth mark may take, in ms. */
export const PROBE_TIMEOUT_MS = 10_000;

/** The PowerShell that prints `pid`'s creation FILETIME. .NET only: no module is loaded. */
function windowsBirthArgs(pid: number): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()`,
  ];
}

const DARWIN_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC0' });

/** Linux: `linux:<boot id>:<starttime ticks>`. `read` is injectable for the tests. */
export function linuxBirthMark(
  pid: number,
  read: (path: string, encoding: 'utf-8') => string,
): string | null {
  try {
    const stat = read(`/proc/${pid}/stat`, 'utf-8');
    // Field 2 is the executable name in parentheses and may itself contain
    // spaces or parentheses; everything after the LAST ')' is unambiguous.
    // Counting from there, `starttime` (field 22) is index 19.
    const ticks = stat
      .slice(stat.lastIndexOf(')') + 2)
      .split(' ')[19]
      ?.trim();
    if (ticks === undefined || !/^\d+$/.test(ticks)) return null;
    const bootId = read('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    if (!/^[0-9a-f-]{8,}$/i.test(bootId)) return null;
    return `linux:${bootId}:${ticks}`;
  } catch {
    return null;
  }
}

/** `win32:<FILETIME>` from what PowerShell printed; null unless it is one integer. */
export function parseWindowsBirth(stdout: string): string | null {
  const line = stdout.trim();
  return /^\d{15,}$/.test(line) ? `win32:${line}` : null;
}

/** `darwin:<lstart>` from `ps -o lstart=` in the C locale and UTC; null when empty. */
export function parseDarwinBirth(stdout: string): string | null {
  const line = stdout.trim().replace(/\s+/g, ' ');
  return /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(line)
    ? `darwin:${line}`
    : null;
}

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

/**
 * The birth mark of `pid`, blocking until it is read; null when this system
 * cannot give it now (another platform, no permission, a process that ended).
 * Null is never a match nor a mismatch for the caller.
 */
export function birthMarkSync(pid: number, timeoutMs: number = PROBE_TIMEOUT_MS): string | null {
  if (!validPid(pid)) return null;
  try {
    if (process.platform === 'linux') return linuxBirthMark(pid, readFileSync);
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', windowsBirthArgs(pid), {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parseWindowsBirth(out);
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: timeoutMs,
        env: DARWIN_ENV(),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parseDarwinBirth(out);
    }
  } catch {
    return null;
  }
  return null;
}

/** The birth mark of `pid`, read without blocking; same values as `birthMarkSync`. */
export function birthMark(
  pid: number,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  if (!validPid(pid)) return Promise.resolve(null);
  if (process.platform === 'linux') return Promise.resolve(linuxBirthMark(pid, readFileSync));
  const run = (file: string, args: string[], env?: NodeJS.ProcessEnv) =>
    new Promise<string | null>((resolve) => {
      execFile(
        file,
        args,
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env },
        (err, stdout) => resolve(err ? null : stdout),
      );
    });
  if (process.platform === 'win32') {
    return run('powershell', windowsBirthArgs(pid)).then((o) =>
      o === null ? null : parseWindowsBirth(o),
    );
  }
  if (process.platform === 'darwin') {
    return run('ps', ['-o', 'lstart=', '-p', String(pid)], DARWIN_ENV()).then((o) =>
      o === null ? null : parseDarwinBirth(o),
    );
  }
  return Promise.resolve(null);
}

/**
 * This process's own mark, read ONCE per process and kept: a process's mark
 * never changes, and on Windows each reading is a PowerShell run (150 to
 * 200 ms measured). A reading that fails is not kept: the next lock tries
 * again, and until then the locks it writes say their holder's mark is
 * unknown, which makes another process stop rather than take them over.
 */
let ownMark: string | undefined;
let ownMarkReading: Promise<string | null> | undefined;

export function ownBirthMarkSync(): string | null {
  if (ownMark !== undefined) return ownMark;
  const mark = birthMarkSync(process.pid);
  if (mark !== null) ownMark = mark;
  return mark;
}

export function ownBirthMark(): Promise<string | null> {
  if (ownMark !== undefined) return Promise.resolve(ownMark);
  ownMarkReading ??= birthMark(process.pid).then((mark) => {
    ownMarkReading = undefined;
    if (mark !== null) ownMark ??= mark;
    return ownMark ?? null;
  });
  return ownMarkReading;
}

/** False only when the OS says no process has this pid (ESRCH); EPERM is a live process. */
export function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// ─── The holder ───────────────────────────────────────────────────────────────

const HolderSchema = z.object({
  pid: z.number().int().positive(),
  /** The OS's mark of the holder's creation. Null where it could not be read. */
  birth: z.string().min(1).nullable(),
  nonce: z.string().min(8),
  /** What the lock is held for, as the holder said it (`nodal-agents up`, …). */
  purpose: z.string(),
  /** ISO instant the lock was taken. */
  since: z.string(),
});
export type LockHolder = z.infer<typeof HolderSchema>;

export type OwnedLockCode = 'LOCK_HELD' | 'LOCK_UNCONFIRMED' | 'LOCK_UNREADABLE' | 'LOCK_FAILED';

/** The lock was not taken. `detail` says why, naming the file; callers add their own sentence. */
export class OwnedLockError extends Error {
  constructor(
    readonly code: OwnedLockCode,
    readonly path: string,
    readonly detail: string,
    readonly holder: LockHolder | null,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${detail}`, options);
    this.name = 'OwnedLockError';
  }
}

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
  holder: LockHolder,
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

/** The holder written in `path`; null when there is no file. Throws LOCK_UNREADABLE otherwise. */
export function readLockHolder(path: string): LockHolder | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new OwnedLockError(
      'LOCK_UNREADABLE',
      path,
      `${path} cannot be read (${(err as Error).message}).`,
      null,
      { cause: err },
    );
  }
  try {
    return HolderSchema.parse(JSON.parse(raw));
  } catch {
    throw new OwnedLockError(
      'LOCK_UNREADABLE',
      path,
      `${path} does not say who holds it. If no process holds it, delete that file.`,
      null,
    );
  }
}

// ─── Taking it ────────────────────────────────────────────────────────────────

/** The OS questions asked, injectable for the tests. Synchronous form. */
export interface SyncLockProbes {
  /** False only when the OS says no process has this pid. */
  isRunning(pid: number): boolean;
  /** Another process's mark, or null; the reading gives up after `timeoutMs`. */
  birthMark(pid: number, timeoutMs: number): string | null;
  /** This process's mark (kept once read), or null. */
  ownBirth(): string | null;
}

/** The same questions, asynchronous form. */
export interface LockProbes {
  isRunning(pid: number): boolean;
  birthMark(pid: number, timeoutMs: number): Promise<string | null>;
  ownBirth(): Promise<string | null>;
}

export const systemSyncProbes: SyncLockProbes = {
  isRunning: isPidRunning,
  birthMark: birthMarkSync,
  ownBirth: ownBirthMarkSync,
};

export const systemProbes: LockProbes = {
  isRunning: isPidRunning,
  birthMark,
  ownBirth: ownBirthMark,
};

/**
 * Points where a test stops a taker to interleave another one (a barrier,
 * not a wait). `takeoverHeld`: the right to remove a dead holder's file is
 * held, the file not removed yet.
 */
export interface LockHooks<R> {
  takeoverHeld?: (deadHolder: LockHolder) => R;
}

export interface OwnedLockOptions {
  /** What the lock is held for, written in it and quoted to whoever finds it held. */
  purpose: string;
  /**
   * How long to keep trying while a LIVE holder has it, in ms; 0 (the default)
   * fails at once. Never applies to an unconfirmed or unreadable lock.
   *
   * THE BOUND OF A TAKE, written here and nowhere else. A take lasts at most:
   *   1. the reading of this process's own mark, before the wait's clock
   *      starts: at most PROBE_TIMEOUT_MS, once per process (it is kept);
   *   2. in its first attempt, one reading per lock file it meets held by a
   *      running process: the lock's holder, then, when a taker ended while
   *      holding it, the holder of a takeover lock, and so on; each at most
   *      PROBE_TIMEOUT_MS. A holder already read in this take is not read
   *      again;
   *   3. then `waitMs`: no try starts after it, and a reading during a later
   *      try is given only what remains (a reading it cuts is LOCK_HELD,
   *      "not confirmed before the wait ended").
   * So with no wait and one live holder met: up to PROBE_TIMEOUT_MS for its
   * mark, plus PROBE_TIMEOUT_MS for this process's own the first time. The
   * first attempt gives each reading its whole bound, else a take with no
   * wait could never confirm nor take over a holder.
   */
  waitMs?: number;
  /** Interval between two tries while waiting, in ms (default 20). */
  pollMs?: number;
}

export interface OwnedLock {
  readonly path: string;
  /** Who holds it: this process. */
  readonly holder: LockHolder;
  /** A holder found gone and taken over on the way in, for the caller to say. */
  readonly tookOver: LockHolder | null;
  /**
   * Remove the file if it still holds our nonce. Synchronous; never throws
   * (it also runs at process exit). Done once the file is no longer ours: a
   * removal that fails is written to stderr as LOCK_NOT_RELEASED and the lock
   * stays held, tried again at the next call and at exit; the next taker
   * finds the holder gone once this process has ended.
   */
  release(): void;
}

type Need = { kind: 'birth'; pid: number } | { kind: 'takeoverHeld'; holder: LockHolder };

/** A mark reading the take's wait cut short: not an answer about the holder. */
const CUT: unique symbol = Symbol('cut');
type Answer = string | null | undefined | typeof CUT;

/**
 * The marks read during ONE take (across the tries of its wait), by the
 * nonce of the lock they were read for. A nonce names one taking of the lock,
 * by one process: its holder's pid, and so its mark, cannot change while that
 * file is there, unless the holder ends. What is kept can only make a take
 * wait wrongly (a holder that ended and whose pid was handed to a new process
 * in between still looks alive, until the take gives up), never give the lock
 * to two: "gone" still needs the pid to run no more, asked at every try, or a
 * mark read different, and a pid that once carried another mark can never be
 * the holder again. An unreadable mark is not kept: it is asked again.
 */
type MarksRead = Map<string, string>;

/**
 * The steps of one attempt, written once for both forms: they yield when an
 * answer must be awaited (a mark) or a test may stop them (a hook).
 */
function* attempt(
  path: string,
  me: LockHolder,
  isRunning: (pid: number) => boolean,
  marks: MarksRead,
): Generator<Need, LockHolder | null, Answer> {
  let tookOver: LockHolder | null = null;
  // Three rounds cover every interleaving that ends well: the holder released
  // between our attempt and our read, or a takeover done and the file created
  // again by somebody faster (who is then alive, and stops us next round).
  for (let round = 0; round < 3; round++) {
    try {
      createFileExclusiveSync(path, JSON.stringify(me));
      return tookOver;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw lockFailed(path, 'created', err);
    }
    const holder = readLockHolder(path);
    if (holder === null) continue; // released in between: try again
    let running = isRunning(holder.pid);
    let birth: string | null = null;
    if (running) {
      const known = marks.get(holder.nonce);
      if (known !== undefined) {
        birth = known;
      } else {
        const answer = yield { kind: 'birth', pid: holder.pid };
        if (answer === CUT) {
          throw new OwnedLockError(
            'LOCK_HELD',
            path,
            `${path} is held by ${holder.purpose} (pid ${holder.pid}, since ${holder.since}), ` +
              'which was running when its creation was asked for; that reading did not ' +
              'finish before the wait ended.',
            holder,
          );
        }
        birth = answer ?? null;
        if (birth !== null) marks.set(holder.nonce, birth);
      }
      // The verdict is given on what is true AFTER the reading, which takes
      // time (a PowerShell run on Windows): the holder may have released the
      // lock meanwhile (another file, or none: the round starts again), or
      // ended (its pid is asked again). Never on what was true before it.
      if (readLockHolder(path)?.nonce !== holder.nonce) continue;
      running = isRunning(holder.pid);
    }
    const verdict = judgeHolder(holder, { running, birth });
    if (verdict.state === 'alive') {
      throw new OwnedLockError(
        'LOCK_HELD',
        path,
        `${path} is held by ${holder.purpose} (pid ${holder.pid}, since ${holder.since}), ` +
          'which is still running.',
        holder,
      );
    }
    if (verdict.state === 'unknown') {
      throw new OwnedLockError(
        'LOCK_UNCONFIRMED',
        path,
        `${path} is held by ${holder.purpose} (since ${holder.since}): ${verdict.reason}, ` +
          'so it cannot be told apart from a holder still at work. ' +
          'If no such process is running, delete that file.',
        holder,
      );
    }
    // Gone. The right to remove ITS file is exclusive, keyed by its nonce.
    const takeover = `${path}.takeover-${holder.nonce}`;
    try {
      yield* attempt(takeover, me, isRunning, marks);
    } catch (err) {
      if (err instanceof OwnedLockError && err.code === 'LOCK_HELD') {
        throw new OwnedLockError(
          'LOCK_HELD',
          path,
          `${path} is being taken over by ${err.holder?.purpose ?? 'another process'} ` +
            `(pid ${err.holder?.pid ?? '?'}) from a holder that has ended (${verdict.reason}).`,
          err.holder,
        );
      }
      throw err;
    }
    // The takeover lock is removed whatever happened under it; an error met
    // under it comes out first, a failure to remove it only when there was none.
    let failure: { err: unknown } | null = null;
    try {
      yield { kind: 'takeoverHeld', holder };
      // Read again under that lock: the file may already be a newer holder's.
      // Between this reading and the removal below, nothing else can remove
      // or replace this file (see WHO REMOVES THE FILE, at `removeIfHolder`):
      // its holder has ended (proven above), so it releases nothing, and every
      // other taker of THIS holder's file needs the takeover lock this process
      // holds now.
      if (readLockHolder(path)?.nonce === holder.nonce) {
        try {
          unlinkQuiet(path);
        } catch (err) {
          throw lockFailed(path, 'taken over from a holder that has ended', err);
        }
        tookOver = holder;
      }
    } catch (err) {
      failure = { err };
    }
    try {
      removeIfHolder(takeover, me.nonce);
    } catch (err) {
      // Left in place, it names this live process: a later taker of the same
      // dead holder is told the lock is held until this process ends.
      failure ??= { err: lockFailed(takeover, 'removed after the takeover', err) };
    }
    if (failure !== null) throw failure.err;
  }
  throw new OwnedLockError(
    'LOCK_HELD',
    path,
    `${path} kept changing hands while this process tried to take it.`,
    null,
  );
}

/**
 * Take the lock at `path`, SYNCHRONOUSLY, or throw `OwnedLockError`. See the
 * header for what blocks and for how long. While waiting (`waitMs`), the
 * thread sleeps between tries.
 */
export function takeOwnedLockSync(
  path: string,
  opts: OwnedLockOptions & { probes?: SyncLockProbes; hooks?: LockHooks<void> },
): OwnedLock {
  const probes = opts.probes ?? systemSyncProbes;
  const me = newHolder(opts.purpose, probes.ownBirth());
  const deadline = Date.now() + (opts.waitMs ?? 0);
  const marks: MarksRead = new Map();
  for (let first = true; ; first = false) {
    const readMs = readBudget(first, deadline);
    try {
      const tookOver = runSync(
        attempt(path, me, probes.isRunning, marks),
        probes,
        opts.hooks,
        readMs,
      );
      return held(path, me, tookOver);
    } catch (err) {
      if (!retryable(err, deadline)) throw stillHeld(err, opts.waitMs);
      sleepSync(Math.min(opts.pollMs ?? 20, Math.max(0, deadline - Date.now())));
    }
  }
}

/** Take the lock at `path`, without blocking the thread, or throw `OwnedLockError`. */
export async function takeOwnedLock(
  path: string,
  opts: OwnedLockOptions & { probes?: LockProbes; hooks?: LockHooks<void | Promise<void>> },
): Promise<OwnedLock> {
  const probes = opts.probes ?? systemProbes;
  const me = newHolder(opts.purpose, await probes.ownBirth());
  const deadline = Date.now() + (opts.waitMs ?? 0);
  const marks: MarksRead = new Map();
  for (let first = true; ; first = false) {
    const readMs = readBudget(first, deadline);
    try {
      const tookOver = await runAsync(
        attempt(path, me, probes.isRunning, marks),
        probes,
        opts.hooks,
        readMs,
      );
      return held(path, me, tookOver);
    } catch (err) {
      if (!retryable(err, deadline)) throw stillHeld(err, opts.waitMs);
      await new Promise((r) =>
        setTimeout(r, Math.min(opts.pollMs ?? 20, Math.max(0, deadline - Date.now()))),
      );
    }
  }
}

/** How long the next mark reading of a try may take (see `waitMs`, THE BOUND OF A TAKE). */
function readBudget(first: boolean, deadline: number): () => number {
  return () => (first ? PROBE_TIMEOUT_MS : Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
}

/** A reading given `ms` that answered nothing in that time was cut by the wait. */
function cutOrMark(mark: string | null, ms: number, startedAt: number): Answer {
  return mark === null && ms < PROBE_TIMEOUT_MS && Date.now() - startedAt >= ms ? CUT : mark;
}

function runSync(
  steps: Generator<Need, LockHolder | null, Answer>,
  probes: SyncLockProbes,
  hooks: LockHooks<void> | undefined,
  readMs: () => number,
): LockHolder | null {
  let next = steps.next();
  while (!next.done) {
    const need = next.value;
    let answer: Answer;
    try {
      if (need.kind === 'birth') {
        const ms = readMs();
        const startedAt = Date.now();
        answer = ms <= 0 ? CUT : cutOrMark(probes.birthMark(need.pid, ms), ms, startedAt);
      } else hooks?.takeoverHeld?.(need.holder);
    } catch (err) {
      next = steps.throw(err);
      continue;
    }
    next = steps.next(answer);
  }
  return next.value;
}

async function runAsync(
  steps: Generator<Need, LockHolder | null, Answer>,
  probes: LockProbes,
  hooks: LockHooks<void | Promise<void>> | undefined,
  readMs: () => number,
): Promise<LockHolder | null> {
  let next = steps.next();
  while (!next.done) {
    const need = next.value;
    let answer: Answer;
    try {
      if (need.kind === 'birth') {
        const ms = readMs();
        const startedAt = Date.now();
        answer = ms <= 0 ? CUT : cutOrMark(await probes.birthMark(need.pid, ms), ms, startedAt);
      } else await hooks?.takeoverHeld?.(need.holder);
    } catch (err) {
      next = steps.throw(err);
      continue;
    }
    next = steps.next(answer);
  }
  return next.value;
}

function newHolder(purpose: string, birth: string | null): LockHolder {
  return {
    pid: process.pid,
    birth,
    nonce: randomBytes(16).toString('hex'),
    purpose,
    since: new Date().toISOString(),
  };
}

function retryable(err: unknown, deadline: number): boolean {
  return err instanceof OwnedLockError && err.code === 'LOCK_HELD' && Date.now() < deadline;
}

/** The last refusal, saying how long it was waited for when it was. */
function stillHeld(err: unknown, waitMs: number | undefined): unknown {
  if (!(err instanceof OwnedLockError) || err.code !== 'LOCK_HELD' || !waitMs) return err;
  return new OwnedLockError(
    'LOCK_HELD',
    err.path,
    `${err.detail} It was still held after ${waitMs} ms.`,
    err.holder,
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function held(path: string, me: LockHolder, tookOver: LockHolder | null): OwnedLock {
  let released = false;
  // Released only once its file is no longer ours. A removal that fails
  // leaves both the flag and the exit hook as they are: the next `release()`,
  // or this process's exit, tries again.
  //
  // What an exit costs at worst: `release()` runs synchronously in the exit
  // hook, and its reading and its removal each wait out another program's
  // passing hold for up to RENAME_RETRY_MS (Windows; `retryTransientHold`):
  // up to twice that bound per lock still held, only while another program
  // holds its file the whole time.
  const release = (): void => {
    if (released) return;
    try {
      removeIfHolder(path, me.nonce);
    } catch (err) {
      process.stderr.write(
        `LOCK_NOT_RELEASED ${path}: ${(err as Error).message} ` +
          '(this process still holds it; tried again at its next release and at its exit; ' +
          'once this process has ended, the next taker finds its holder gone)\n',
      );
      return;
    }
    released = true;
    process.removeListener('exit', release);
  };
  process.on('exit', release);
  return { path, holder: me, tookOver, release };
}

/**
 * A file-system failure on the lock's own files (EPERM, EBUSY, a volume with
 * no hard links, a folder that vanished): named, with the file and the cause,
 * never a bare system error and never retried.
 */
function lockFailed(path: string, doing: string, err: unknown): OwnedLockError {
  const e = err as NodeJS.ErrnoException;
  const why = e.code !== undefined ? `${e.code}: ${e.message}` : String(err);
  return new OwnedLockError('LOCK_FAILED', path, `${path} could not be ${doing} (${why}).`, null, {
    cause: err,
  });
}

/**
 * WHO REMOVES THE FILE. A lock file at `path`, written by a holder H, is
 * removed by two hands only, both after checking it still names H's nonce:
 *
 *   1. H itself, in `release()` (here). Nothing can replace H's file between
 *      that check and the removal: only hand 2 removes another process's file,
 *      and it needs H to be proven gone, while H is running this very code.
 *   2. A taker that has proven H gone (its pid runs no more, or it carries
 *      another birth mark) and holds the takeover lock keyed by H's nonce
 *      (`attempt`). H, gone, releases nothing; another taker of H's file needs
 *      that same takeover lock, held by this one until the removal is done.
 *
 * Both rest on one fact: a holder that is RUNNING is never proven gone. Its
 * pid answers, and the mark another process reads for it is the mark it wrote
 * for itself (`ownBirthMark` and `birthMark` read the same OS record; proven
 * by a real holder process in owned-lock.test.ts, on every system the CI
 * runs). A mark that cannot be read proves nothing (`unknown`).
 */
//
// Returns once the file no longer holds `nonce`; throws when that cannot be
// said (the file cannot be read, or removed, past another program's passing
// hold). A file that says nothing readable is not ours: ours is written whole
// before it is linked into place.
function removeIfHolder(path: string, nonce: string): void {
  let raw: string;
  try {
    raw = retryTransientHold(() => readFileSync(path, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const holder = HolderSchema.safeParse(safeJson(raw));
  if (holder.success && holder.data.nonce === nonce) unlinkQuiet(path);
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Remove a lock file; absent is done. THE REMOVALS OF THIS MODULE all go
 * here, under the same passing-hold policy as a rename (`retryTransientHold`):
 * a holder's own release (`removeIfHolder`, from `release()`), the removal of
 * a dead holder's file under its takeover lock (`attempt`), and the removal of
 * that takeover lock after it (`removeIfHolder`).
 */
function unlinkQuiet(path: string): void {
  try {
    retryTransientHold(() => unlinkSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
