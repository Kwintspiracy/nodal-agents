// postgres.ts — the embedded Postgres: its state on disk, its one stop
// (`stopCluster`), its start (`startEmbeddedPostgres`), its role's password.
// Every program of Postgres is launched through `postgres-launch.ts`.

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { processNotGone } from '@nodal-agents/shared/process-state';
import { renameWithRetry } from '@nodal-agents/shared/rename-with-retry';
import { PG_DATA_DIR } from './config.ts';
import { runWindowsPowerShell } from './windows-powershell.ts';
import { importEmbeddedPostgresBinaries } from './embedded-postgres-module.ts';
import { openAdminSession, type AdminSession } from '@nodal-agents/db/admin-session';
import {
  clusterBinaries,
  initCluster,
  launchEnv,
  refuseBinaryFolder,
  runPgCtlStop,
  runsAsRoot,
  startCluster,
  startStoppedError,
  type ClusterBinaries,
  type LaunchOutcome,
} from './postgres-launch.ts';
import { applyPostgresLoggingConfig, postgresLogDirFor } from './pg-logging.ts';
import { isPrintableAscii, isScramSha256Verifier, scramSha256Verifier } from './scram-verifier.ts';
import {
  formatForeignSkip,
  judgeClaimedPostmaster,
  ownedPostgresPids,
  parseProcessRows,
  type ClaimVerdict,
  type LockfileClaim,
} from './orphans.ts';
import { LEGACY_PG_PASSWORD } from '@nodal-agents/shared/nodal-config';

/** What a reading found — and whether a process TABLE was behind it. */
export interface ProcessTableReading {
  /**
   * False when no process table was read: on a host that has none, or after a
   * probe that failed. `owned` can still be non-empty — the single-pid checks
   * confirm the lockfile's claim without a table — but no ancestry was walked,
   * so no workers are in the answer.
   */
  read: boolean;
  owned: number[];
  /**
   * What the evidence says about the pid the lockfile claims: `ours` (proven),
   * `not-ours` (a disproof was actually obtained) or `unknown` (anything
   * missing or unreadable). `read` says a table was read; this says what the
   * evidence PROVED, and it is what a destructive caller keys on (`reset`).
   */
  claim: ClaimVerdict;
}

/**
 * The postmaster PID recorded in `<dataDir>/postmaster.pid`, or null when the
 * lockfile is absent, unreadable, or written for ANOTHER data directory. Says
 * nothing about whether that process is still alive — see `livePostmasterPid`.
 *
 * Line 2 of the lockfile is the data directory the postmaster was started with.
 * Checking it costs nothing and catches a lockfile that was copied, restored
 * from a backup, or left behind by a different cluster — a file whose pid we
 * would otherwise hand straight to `SIGKILL` (finding C3). A lockfile too old
 * to carry the line is accepted as before, so nothing that worked stops.
 */
export function readPostmasterPid(dataDir: string = PG_DATA_DIR): number | null {
  return readPostmasterClaim(dataDir)?.pid ?? null;
}

/**
 * Everything `<dataDir>/postmaster.pid` claims: the pid on line 1 and the start
 * time on line 3 (epoch SECONDS, written by the postmaster itself).
 *
 * The start time is what makes an ordinary RECYCLED pid detectable. A lockfile
 * survives a crash, the OS hands its pid to somebody else, and nothing about
 * that new process — not its name, not its path, not its ancestry — says it is
 * not ours. Its creation date usually does.
 *
 * USUALLY, not always, and the residue is worth stating exactly. The check is a
 * WINDOW, currently two seconds, so it accepts anything born within it — a pid
 * recycled that fast needs no clock trickery at all. Wind the wall clock back
 * BEFORE the stranger is created and the window is not even needed: it is born
 * at an instant that reads the same as the recorded one, and no stored
 * timestamp separates the two generations.
 *
 * On Linux `postmasterHoldsDataDir` closes both, with a proof that has no clock
 * in it. On Windows there is no equivalent cheap reading, so there the residue
 * stands. Named rather than papered over.
 */
export function readPostmasterClaim(dataDir: string = PG_DATA_DIR): LockfileClaim | null {
  try {
    const state = readLockfileState(dataDir);
    return state.kind === 'claim' ? state.claim : null;
  } catch {
    return null;
  }
}

/**
 * What `<dataDir>/postmaster.pid` says, with its four answers kept apart:
 * no file, a file that names no pid, a file written for another data
 * directory, a claim. A file that cannot be READ (anything but "it is not
 * there") is not one of them: it throws, and the caller says so.
 */
export type LockfileState =
  | { kind: 'absent' }
  | { kind: 'no-pid' }
  | { kind: 'foreign-dir'; pid: number; recorded: string }
  | { kind: 'claim'; claim: LockfileClaim };

export function readLockfileState(dataDir: string): LockfileState {
  let text: string;
  try {
    text = readFileSync(join(dataDir, 'postmaster.pid'), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw err;
  }
  const lines = text.split('\n');
  const pid = Number.parseInt(lines[0]?.trim() ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0) return { kind: 'no-pid' };
  const recorded = lines[1]?.trim();
  if (recorded !== undefined && recorded !== '' && !sameDirectory(recorded, dataDir)) {
    process.stderr.write(
      `POSTMASTER_PID_FOREIGN_DATA_DIR pid=${pid} recorded=${recorded} expected=${dataDir}\n`,
    );
    return { kind: 'foreign-dir', pid, recorded };
  }
  const seconds = Number.parseInt(lines[2]?.trim() ?? '', 10);
  return {
    kind: 'claim',
    claim: { pid, startedAtSeconds: Number.isInteger(seconds) && seconds > 0 ? seconds : null },
  };
}

/**
 * Two spellings of ONE directory.
 *
 * Case is folded on Windows and NOWHERE ELSE. Folding it everywhere made
 * `/srv/PG/data` and `/srv/pg/data` the same directory, and on a
 * case-sensitive filesystem those are two different clusters — so a pid
 * recycled from one to the other passed the very check that exists to tell
 * them apart (pass-8 finding R1). The filesystem's own rule is the only rule.
 */
function sameDirectory(a: string, b: string): boolean {
  const clean = (v: string): string =>
    process.platform === 'win32'
      ? v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      : // A backslash is a legal character in a POSIX filename, so turning it
        // into a separator made `/srv/pg\data` and `/srv/pg/data` — two real,
        // different directories — compare equal (pass-9 finding R2). Only the
        // trailing separator is dropped.
        v.replace(/\/+$/, '');
  return clean(a) === clean(b);
}

/**
 * The PID recorded for this data dir, when it is not known to have exited —
 * otherwise null. Not "alive": `isPidRunning` leans conservative on any probe
 * error that is not ESRCH, and this name inherits that limit rather than
 * hiding it.
 *
 * This is the only reliable way to see a dead-but-not-gone Postgres. Detection
 * by listening port cannot: a postmaster that crashed its startup (or is mid
 * shutdown) holds no socket, so `netstat` shows nothing — while its Win32
 * shared-memory section, which is keyed to the DATA DIR and not the port, is
 * still attached. That is exactly the orphan whose next `up` dies with FATAL
 * "pre-existing shared memory block is still in use", and exactly the one a
 * port scan reports as absent (field-confirmed 2026-08-20).
 */
export function livePostmasterPid(dataDir: string = PG_DATA_DIR): number | null {
  const pid = readPostmasterPid(dataDir);
  return pid !== null && isPidRunning(pid) ? pid : null;
}

/**
 * Has this pid NOT been established as gone?
 *
 * The honest reading of the name, and the difference matters. The reading is
 * the shared one (`processState`, @nodal-agents/shared/process-state): gone
 * when nothing holds the number OR when what holds it is a zombie, an exited
 * process its parent has not reaped (a stop used to poll one until its budget
 * ran out, run 50450827307). A reading that establishes nothing returns true
 * here — "not proven gone", which is the conservative side for a lockfile we
 * must not delete out from under a live server.
 *
 * It is not a licence to kill anything: every caller that acts on a pid still
 * has to get past the directory proof and the start-time match.
 *
 * Split out so a caller holding a pid can ask about THAT pid, instead of going
 * through `livePostmasterPid` and re-reading the lockfile underneath it.
 */
export function isPidRunning(pid: number): boolean {
  return processNotGone(pid);
}

/**
 * The Postgres processes this install owns, found by asking the OS rather than
 * by reading our own bookkeeping.
 *
 * The last resort, and it earned its place: on 2026-08-20 a postmaster survived
 * with NO listening socket and NO `postmaster.pid` — the lockfile had been
 * removed while the process lived on holding the shared-memory block. Detection
 * by port could not see it (nothing to see) and detection by data dir could not
 * either (nothing to read), so `up` failed on the opaque FATAL with no orphan
 * reported. Both earlier probes rely on state the crash can destroy; this one
 * relies on the process table, which it cannot.
 *
 * Windows-only (WMI). Everywhere else, and on any failure, it says so with
 * `read: false` rather than an empty list: "I could not look" and "there is
 * nothing there" are different facts, and only one of them licenses a kill.
 *
 * It ATTRIBUTES nothing. The rows it reads only CONFIRM what our own data
 * directory already claims — see `ownedPostgresPids` for why the question runs
 * that way round. Nothing here is decided from a command line: three passes of
 * review found three different spellings of our path on a foreign cluster's
 * command line, and on 2026-09-14 one of them cost a live database.
 */
export async function postgresProcessesForDataDir(
  dataDir: string = PG_DATA_DIR,
): Promise<ProcessTableReading> {
  // Not Windows: there is no table to read. The data directory still answers,
  // and the claim is still CONFIRMED — by asking the OS about that ONE pid:
  // which directory it runs out of, and when it started. Where either is
  // unanswerable, nothing is owned. `read: false` tells the caller no ancestry
  // was walked, so no workers are in the answer.
  if (process.platform !== 'win32') return unconfirmedReading(dataDir);
  try {
    // Through the one helper (#1057): `Get-CimInstance` and `Get-Date` are
    // found among the system modules whoever started `nodal`.
    const { stdout, stderr, exitCode } = await runWindowsPowerShell(
      // `CreationDate` is the load-bearing field: it tells one generation of
      // a pid from the next, which is the only thing that catches a pid the
      // OS recycled onto a stranger. It goes BEFORE the command line, the one
      // field that may itself carry a `|`. The command line is kept for the
      // log line that says what was left alone — never to decide ownership.
      'Get-CimInstance Win32_Process -Filter "Name=\'postgres.exe\'" | ' +
        // `[datetime]'…Z'` parses as LOCAL time, so the epoch itself landed on
        // the wrong side of the offset: measured here, eight hours out
        // (finding R4). `Get-Date … | ToUniversalTime` gives a Utc-kind
        // epoch, and the millisecond value then matches the real instant.
        'ForEach-Object { $ms = if ($_.CreationDate) ' +
        "{ [int64]($_.CreationDate.ToUniversalTime() - (Get-Date '1970-01-01T00:00:00Z')" +
        '.ToUniversalTime()).TotalMilliseconds } else { 0 }; ' +
        '"$($_.ProcessId)|$($_.ParentProcessId)|$ms|$($_.CommandLine)" }',
      10_000,
    );
    if (exitCode !== 0) {
      // The probe could not ANSWER. That is not the same fact as "no Postgres
      // is running", and telling the two apart is the whole point: a boot that
      // reasons about a process table it never read is guessing (finding C6,
      // invariant #4).
      process.stderr.write(
        `ORPHAN_PROBE_UNREADABLE exit=${String(exitCode)} stderr=${stderr.trim().slice(0, 200)}\n`,
      );
      return unconfirmedReading(dataDir);
    }
    const rows = parseProcessRows(stdout);
    const lockfileClaim = readPostmasterClaim(dataDir);
    // The list can only CONFIRM. A pid missing from it proves nothing (a partial
    // read still exits 0), so when the claimed pid is absent it is asked about
    // DIRECTLY: only a positive answer about that pid can disprove the claim.
    const direct =
      lockfileClaim !== null && !rows.some((row) => row.pid === lockfileClaim.pid)
        ? await queryPidDirectWin(lockfileClaim.pid)
        : undefined;
    const ownership = {
      rows,
      tableRead: true,
      // The data directory answers; this table only confirms.
      claim: lockfileClaim,
      ...(direct === undefined ? {} : { direct }),
    };
    const { owned, skipped } = ownedPostgresPids(ownership);
    // Loud, not silent: a candidate left alone is reported with a code.
    for (const entry of skipped) process.stderr.write(`${formatForeignSkip(entry)}\n`);
    return { read: true, owned, claim: judgeClaimedPostmaster(ownership) };
  } catch (err) {
    process.stderr.write(
      `ORPHAN_PROBE_UNREADABLE error=${err instanceof Error ? err.message : String(err)}\n`,
    );
    return unconfirmedReading(dataDir);
  }
}

/**
 * The OS questions `unconfirmedReading` asks about ONE pid, injectable so the
 * verdict logic runs on every platform in a test.
 */
export interface SinglePidProbes {
  isRunning: (pid: number) => boolean;
  /** True/false when the kernel says; null when it cannot be asked. */
  holdsDataDir: (pid: number, dataDir: string) => boolean | null;
  startedAtMs: (pid: number) => number | null;
}

const realProbes: SinglePidProbes = {
  isRunning: (pid) => isPidRunning(pid),
  holdsDataDir: (pid, dataDir) => postmasterHoldsDataDir(pid, dataDir),
  startedAtMs: (pid) => processStartedAtMs(pid),
};

/**
 * Ask WMI about ONE pid, directly (not through a list it might be missing from):
 * its executable name and creation date. Undefined when the query did not
 * answer or found nothing — which proves nothing about the pid.
 */
export async function queryPidDirectWin(
  pid: number,
): Promise<{ exe: string; startedAt?: number } | undefined> {
  try {
    // Through the one helper (#1057), like every PowerShell call of the CLI.
    const { stdout, exitCode } = await runWindowsPowerShell(
      `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ForEach-Object { ` +
        '$ms = if ($_.CreationDate) ' +
        "{ [int64]($_.CreationDate.ToUniversalTime() - (Get-Date '1970-01-01T00:00:00Z')" +
        '.ToUniversalTime()).TotalMilliseconds } else { 0 }; ' +
        '"$($_.Name)|$ms" }',
      10_000,
    );
    if (exitCode !== 0) return undefined;
    const line = stdout.split(/\r?\n/).find((l) => l.includes('|'));
    if (line === undefined) return undefined;
    const cut = line.lastIndexOf('|');
    const exe = line.slice(0, cut).trim();
    const ms = Number.parseInt(line.slice(cut + 1), 10);
    if (exe === '') return undefined;
    return { exe, ...(Number.isInteger(ms) && ms > 0 ? { startedAt: ms } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * What we own when the process table could not be read.
 *
 * NOT "the pid our data directory claims, if it is alive" — liveness is the
 * cheapest of the three things asked here, and the summary used to stop at it
 * (pass-11 finding R2). The pid has to be claimed by our lockfile, not known to
 * be gone, still running OUT of our data directory, and started when the
 * lockfile says. The last two are refusals when unanswerable; the liveness
 * probe is the one that leans the other way, because its only conclusive answer
 * is ESRCH (see `isPidRunning`). Every refusal writes a code — two of these
 * returns were silent until pass 12, and a refusal nobody can debug is barely
 * better than a wrong answer.
 *
 * `up` used to reach for `livePostmasterPid()` itself in this case — a second,
 * looser answer to the one question this module exists to answer, and it
 * accepted pids the confirmed set had refused (pass-4 finding R1). One source,
 * here, so a refusal cannot be walked around. No workers are claimed: with no
 * table there is no ancestry to walk.
 */
export function unconfirmedReading(
  dataDir: string,
  probes: SinglePidProbes = realProbes,
): ProcessTableReading {
  const claim = readPostmasterClaim(dataDir);
  if (claim === null) {
    // Silent until pass 12: a refusal with no code is a refusal nobody can
    // debug, and the summary above promised one for every condition.
    process.stderr.write(`ORPHAN_PROBE_NO_CLAIM dataDir=${dataDir}\n`);
    return {
      read: false,
      owned: [],
      claim: { verdict: 'unknown', reason: 'no postmaster.pid claims this data dir' },
    };
  }
  // Ask about THE PID WE READ, not about whatever the lockfile says a moment
  // later. `livePostmasterPid` re-reads the file, so a lockfile that vanished
  // or changed pid between the two reads produced "this pid is not alive" for a
  // process that had never been probed at all (pass-13 finding R1). The refusal
  // was safe; the diagnostic accused a death nobody had established.
  if (!probes.isRunning(claim.pid)) {
    process.stderr.write(`ORPHAN_PROBE_CLAIMED_PID_NOT_ALIVE pid=${claim.pid}\n`);
    return {
      read: false,
      owned: [],
      claim: { verdict: 'not-ours', reason: `lockfile pid ${claim.pid} is not running` },
    };
  }
  // Liveness is NOT confirmation. A stale lockfile whose pid the OS has since
  // handed to a stranger reads exactly like our own postmaster — the hole pass
  // 4 closed for the Windows path and pass 5 found still open here. So the OS
  // is asked about THIS pid alone, which needs no process table, and TWO proofs
  // must hold.
  //
  // The start time catches an ordinary recycled pid. The working directory
  // catches what a clock comparison cannot, and that is more than a wound-back
  // clock: the time check is a WINDOW, so a pid reused inside it passes on its
  // own (see `readPostmasterClaim` for both shapes of that residue).
  //
  // The three answers keep their meaning in the verdict: the kernel saying the
  // process runs out of ANOTHER directory is a DISPROOF (`not-ours`); the
  // question going unanswerable is not (`unknown`).
  const holdsDataDir = probes.holdsDataDir(claim.pid, dataDir);
  if (holdsDataDir !== true) {
    process.stderr.write(
      `ORPHAN_PROBE_NOT_IN_DATA_DIR pid=${claim.pid} holds=${String(holdsDataDir)}\n`,
    );
    return {
      read: false,
      owned: [],
      claim:
        holdsDataDir === false
          ? { verdict: 'not-ours', reason: `pid ${claim.pid} does not run out of ${dataDir}` }
          : {
              verdict: 'unknown',
              reason: `whether pid ${claim.pid} runs out of ${dataDir} cannot be asked on this platform`,
            },
    };
  }
  const startedAt = probes.startedAtMs(claim.pid);
  if (startedAt === null) {
    process.stderr.write(
      `ORPHAN_PROBE_NO_START_TIME pid=${claim.pid} platform=${process.platform}\n`,
    );
    return {
      read: false,
      owned: [],
      claim: { verdict: 'unknown', reason: `the start time of pid ${claim.pid} cannot be read` },
    };
  }
  const ownership = {
    rows: [{ pid: claim.pid, ppid: 0, commandLine: '', startedAt }],
    tableRead: true,
    claim,
  };
  const { owned, skipped } = ownedPostgresPids(ownership);
  // The last refusal — a lockfile with no start time on line 3, or a start
  // time that disagrees — happened INSIDE the classifier, and its reason was
  // being dropped here (pass-12 finding R2).
  for (const entry of skipped) process.stderr.write(`${formatForeignSkip(entry)}\n`);
  return { read: false, owned, claim: judgeClaimedPostmaster(ownership) };
}

/**
 * Does this process hold OUR data directory as its working directory?
 *
 * A clock-free proof, and the reason it exists: no comparison of wall-clock
 * times survives the wall clock being wound back, so a start time alone cannot
 * settle a recycled pid. PostgreSQL's postmaster `chdir()`s into its data
 * directory at startup and stays there, so `/proc/<pid>/cwd` — a symlink the
 * KERNEL maintains, not a string the process chose — points at it for as long
 * as it lives.
 *
 * This is not the command line wearing a different hat. A command line is what
 * a process SAYS; this is what the kernel knows it HAS. A stranger would have
 * to be running out of our data directory to fake it.
 *
 * Null where the platform or permissions make it unanswerable, and the caller
 * treats that as "not proven" rather than as a yes.
 */
function postmasterHoldsDataDir(pid: number, dataDir: string): boolean | null {
  if (process.platform !== 'linux') return null;
  try {
    return sameDirectory(realpathSync(`/proc/${pid}/cwd`), realpathSync(dataDir));
  } catch {
    return null;
  }
}

/**
 * When this pid started, in epoch milliseconds, asked of the OS about ONE pid —
 * no process table needed. Null when this platform cannot say.
 *
 * Linux keeps it in `/proc/<pid>/stat` field 22, in clock ticks since boot;
 * `/proc/uptime` turns that into an instant. Where neither is available the
 * answer is null, and the caller refuses rather than attributing a pid it
 * cannot date.
 *
 * It is NOT proof on its own — see the rollback counter-example inside — and
 * the caller pairs it with `postmasterHoldsDataDir`.
 */
export function processStartedAtMs(pid: number): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    // Field 2 is the executable name in parentheses and may itself contain
    // spaces or parentheses; everything after the LAST ')' is unambiguous.
    // Counting from there, `starttime` (field 22) is index 19.
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticksSinceBoot = Number.parseInt(after[19] ?? '', 10);
    if (!Number.isFinite(ticksSinceBoot)) return null;
    // `/proc/uptime`, not `/proc/stat`'s `btime`: `btime` comes from
    // `getboottime64`, which Linux shifts when the wall clock is set, so the
    // same reading gives different answers across a clock change.
    //
    // Anchoring on the current clock does NOT make this rollback-proof, and
    // the comment here used to claim it did. Worked counter-example: postmaster
    // at B+1000, its pid recycled at B+2000, clock then wound back 1000 s — at
    // uptime 3000 the arithmetic lands exactly on B+1000, the value sitting in
    // the stale lockfile. No wall-clock comparison survives a wall-clock
    // rollback, because both sides move together. That is why
    // `postmasterHoldsDataDir` exists: a second proof with no clock in it.
    const uptimeSeconds = Number.parseFloat(
      readFileSync('/proc/uptime', 'utf-8').split(' ')[0] ?? '',
    );
    if (!Number.isFinite(uptimeSeconds)) return null;
    // USER_HZ is 100 on every Linux this runs on; a process cannot read it, and
    // `getconf CLK_TCK` would mean spawning a shell. If it were anything else,
    // the elapsed time comes out scaled, the comparison misses, and the pid is
    // refused — again the safe direction, never a false match.
    const elapsedSeconds = uptimeSeconds - ticksSinceBoot / 100;
    return Date.now() - elapsedSeconds * 1000;
  } catch {
    return null;
  }
}

/**
 * Remove a stale postmaster.pid file when the recorded PID is no longer
 * alive. Postgres refuses to start when the lockfile exists, even if the
 * owning process is dead — common after an unclean shutdown on Windows.
 *
 * Safe: only deletes the file when we can prove the recorded PID is not a
 * running process. If the PID is alive (or we can't check), we leave the
 * lockfile alone — tearing it down for a live Postgres would be a disaster.
 */
function clearStalePostmasterPid(dataDir: string): void {
  const pidFile = join(dataDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;
  if (readPostmasterPid(dataDir) === null) return;
  // Alive (or unprovable) — Postgres really is running, do NOT touch the lockfile.
  if (livePostmasterPid(dataDir) !== null) return;
  try {
    unlinkSync(pidFile);
  } catch {
    /* best-effort */
  }
}

export interface PostgresHandle {
  url: string;
  /** True when pgvector extension was successfully loaded; false when we fell back to keyword-only memory. */
  vectorAvailable: boolean;
  /**
   * True when this start found the role on the shipped password and moved it
   * to the one it was given (`ensureRolePassword`). The caller says so; this
   * module stays quiet.
   */
  passwordReplaced: boolean;
  /**
   * The stop of the cluster THIS start began (`stopCluster` given its
   * identity, pid and start time, read right after the start): a cluster
   * another start put in the same folder since is left running, and the
   * answer is `absent` (#1297). Within `budgetMs`
   * (CLUSTER_STOP_BUDGET_MS when not given). The cluster is not a child of this
   * process: it outlives it on every system (pg_ctl starts it), so
   * `up --detach` simply exits, and `nodal-agents down` stops it.
   */
  stop: (budgetMs?: number) => Promise<StopResult>;
}

/**
 * How long a stop of the cluster may take, everywhere but on the closing of
 * Windows' console (see `up`): `down`, the error paths of `up`, its signals.
 *
 * Generous: `pg_ctl stop -m fast` is normally a second or two, and a postmaster
 * winding down background workers can be slower. What it rules out is the
 * UNBOUNDED case: a cluster in crash recovery, where the stop was measured
 * not returning at all within 60 s on GitHub's Linux runner (issue #127,
 * `postgres-logging.pg.test.ts`, 2026-09-16).
 */
export const CLUSTER_STOP_BUDGET_MS = 60_000;

/**
 * What became of the cluster when it was asked to stop: the state READ after
 * the stop, never assumed.
 *
 *   · `absent`: no postmaster claims the data directory (no lockfile, or a
 *     lockfile whose pid has exited). Says nothing about who stopped it: this
 *     call did not.
 *   · `stopped`: this call ran `pg_ctl stop`, and the postmaster is gone.
 *   · `still-running`: the postmaster is ours and was asked to stop, and it is
 *     still there when the budget runs out.
 *   · `refused`: a postmaster claims the directory and Nodal signals no one,
 *     for the reason given (not ours, not confirmed, no readable pid, root,
 *     pg_ctl refused or missing).
 *   · `unknown`: the state could not be read, before or after the stop; the
 *     reason, and whether a stop was requested, are given. A caller treats it
 *     as `still-running` for its exit code, never as `absent` or `stopped`.
 */
export type StopResult =
  | { state: 'absent'; detail: string }
  | { state: 'stopped'; pid: number }
  | { state: 'still-running'; pid: number; budgetMs: number }
  | {
      state: 'refused';
      pid: number | null;
      code:
        | 'NO_PID'
        | 'FOREIGN'
        | 'UNCONFIRMED'
        | 'ROOT'
        | 'LOCKFILE_CHANGED'
        | 'PG_CTL_NOT_FOUND'
        | 'PG_CTL_REFUSED';
      detail: string;
    }
  | { state: 'unknown'; pid: number | null; reason: string; stopRequested: boolean };

/** One line, for every caller, saying what the database was left as. */
export function describeStopResult(r: StopResult): string {
  switch (r.state) {
    case 'absent':
      return `The database was not running: ${r.detail}.`;
    case 'stopped':
      return `The database (pid ${r.pid}) was stopped.`;
    case 'still-running':
      return (
        `The database (pid ${r.pid}) is still running ${Math.round(r.budgetMs / 1000)} s after ` +
        'it was asked to stop; `nodal-agents down` stops it.'
      );
    case 'refused':
      return (
        `The database${r.pid === null ? '' : ` (pid ${r.pid})`} was not stopped: ${r.detail}. ` +
        'Nothing was signalled.'
      );
    case 'unknown':
      return (
        `The state of the database could not be read: ${r.reason}. ` +
        (r.stopRequested ? 'A stop had been requested.' : 'No stop was requested.')
      );
  }
}

/**
 * The original error, its text word for word, followed by the state the
 * database was left in. Same class, same code: only the text grows.
 */
export function withDatabaseState(err: unknown, r: StopResult): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  error.message = `${error.message}\n  ${describeStopResult(r)}`;
  (error as Error & { databaseState?: StopResult }).databaseState = r;
  return error;
}

/** The state `withDatabaseState` added to an error, or null when it added none. */
export function databaseStateOf(err: unknown): StopResult | null {
  return (err as { databaseState?: StopResult } | null)?.databaseState ?? null;
}

/** What `stopCluster` asks of the world, injectable so its rule runs without a cluster. */
export interface StopDeps {
  /** Which postgres pids are this install's, and the verdict on the claimed one. */
  ownership?: (dataDir: string) => Promise<{ owned: ReadonlySet<number>; claim: ClaimVerdict }>;
  isRunning?: (pid: number) => boolean;
  isRoot?: () => boolean;
  /** One `pg_ctl stop -W`: the request, sent under its own bound. */
  runStop?: (dataDir: string) => Promise<LaunchOutcome>;
}

const realStop = async (dataDir: string): Promise<LaunchOutcome> => {
  const bins: ClusterBinaries = await clusterBinaries();
  return runPgCtlStop(bins, launchEnv(dataDir));
};

/**
 * Two readings of `postmaster.pid` name the same postmaster: the same pid AND
 * the same start time (line 3, written by the postmaster itself). The pid alone
 * is not an identity: the next cluster of the same folder can be given it.
 */
function sameIdentity(a: LockfileClaim, b: LockfileClaim): boolean {
  return a.pid === b.pid && a.startedAtSeconds === b.startedAtSeconds;
}

const describeIdentity = (c: LockfileClaim): string =>
  `pid ${c.pid}, started at ${c.startedAtSeconds === null ? 'an unwritten time' : String(c.startedAtSeconds)}`;

/**
 * THE stop of the cluster in `dataDir`, for every caller (`up`, its error
 * paths and signals, its orphan step, `down`, a failed start).
 *
 * Two intentions, and each caller says which one it carries (#1297):
 *   · "whatever runs in the folder" (`only` null): `down`, `up`'s orphan
 *     step, a start that failed before its postmaster could be identified;
 *   · "the cluster I started" (`only`, the identity read in `postmaster.pid`
 *     right after the start): the handle `startEmbeddedPostgres` returns. A
 *     stop that comes late, once that cluster is gone and another start has
 *     put a new one in the same folder, finds another identity there and
 *     answers `absent` without touching it. Before #1263 the handle held the
 *     package's child process, and could reach nothing else.
 *
 * One rule (#1281):
 * the stop never waits for an event that may already have happened. It READS
 * the state, acts only on a postmaster it can prove is this install's, reads
 * the state again, and says what it found. No fallback: there is no second
 * way to stop it here.
 *
 * The request and the wait are two steps. `pg_ctl stop -W` sends the
 * fast-shutdown request and returns, under its own bound
 * (`PG_CTL_STOP_REQUEST_BOUND_MS`): a postmaster proven this install's gets
 * the request whatever is left of `budgetMs`, zero included. `budgetMs` bounds
 * the wait for its exit, read here, from the call's start: past it the result
 * is `still-running`, the request already sent.
 */
export async function stopCluster(
  dataDir: string,
  budgetMs: number,
  deps: StopDeps = {},
  only: LockfileClaim | null = null,
): Promise<StopResult> {
  const deadline = Date.now() + budgetMs;
  const isRunning = deps.isRunning ?? isPidRunning;
  const ownership =
    deps.ownership ??
    (async (dir: string) => {
      const reading = await postgresProcessesForDataDir(dir);
      return { owned: new Set(reading.owned), claim: reading.claim };
    });
  const isRoot = deps.isRoot ?? runsAsRoot;
  const runStop = deps.runStop ?? realStop;
  const unreadable = (err: unknown, pid: number | null, stopRequested: boolean): StopResult => {
    const e = err as NodeJS.ErrnoException;
    const reason = `${e?.message ?? String(err)}${typeof e?.code === 'string' ? ` (${e.code})` : ''}`;
    process.stderr.write(`POSTGRES_STATE_UNREADABLE dataDir=${dataDir} reason=${reason}\n`);
    return { state: 'unknown', pid, reason, stopRequested };
  };

  let lock: LockfileState;
  try {
    lock = readLockfileState(dataDir);
  } catch (err) {
    return unreadable(err, null, false);
  }
  if (lock.kind === 'absent') {
    return { state: 'absent', detail: `no postmaster claims ${dataDir}` };
  }
  if (lock.kind !== 'claim') {
    process.stderr.write(`KILL_REFUSED code=POSTGRES_NO_PID dataDir=${dataDir}\n`);
    return {
      state: 'refused',
      pid: null,
      code: 'NO_PID',
      detail: `${join(dataDir, 'postmaster.pid')} names no readable pid for this data directory`,
    };
  }
  const pid = lock.claim.pid;
  if (only !== null && !sameIdentity(lock.claim, only)) {
    return {
      state: 'absent',
      detail:
        `the postmaster this start began (${describeIdentity(only)}) no longer claims ${dataDir}; ` +
        `${describeIdentity(lock.claim)} does, started by another start, and was left running`,
    };
  }
  if (!isRunning(pid)) {
    return {
      state: 'absent',
      detail: `postmaster.pid in ${dataDir} names pid ${pid}, which has exited`,
    };
  }

  // pg_ctl refuses to run as root, before any signal is sent: asked before
  // whose postmaster it is, since root can stop none. Root often cannot read
  // another account's process (/proc/<pid>/cwd without CAP_SYS_PTRACE in a
  // container), and the reason given was then UNCONFIRMED (run 50441454713).
  if (isRoot()) {
    process.stderr.write('PG_CTL_SKIPPED_ROOT — pg_ctl refuses to run as root\n');
    return {
      state: 'refused',
      pid,
      code: 'ROOT',
      detail:
        'pg_ctl refuses to run as root; run `nodal-agents down` from the account that started it',
    };
  }

  let owned: { owned: ReadonlySet<number>; claim: ClaimVerdict };
  try {
    owned = await ownership(dataDir);
  } catch (err) {
    return unreadable(err, pid, false);
  }
  if (owned.claim.verdict === 'not-ours') {
    process.stderr.write(`KILL_REFUSED code=FOREIGN_POSTGRES pid=${pid}\n`);
    return {
      state: 'refused',
      pid,
      code: 'FOREIGN',
      detail: `postmaster.pid names a process that is not this install's postmaster (${owned.claim.reason})`,
    };
  }
  if (!owned.owned.has(pid)) {
    process.stderr.write(`KILL_REFUSED code=POSTGRES_UNCONFIRMED pid=${pid}\n`);
    return {
      state: 'refused',
      pid,
      code: 'UNCONFIRMED',
      detail: `nothing could confirm it is this install's postmaster (${owned.claim.reason})`,
    };
  }
  // pg_ctl signals WHATEVER pid the lockfile names when it runs. The
  // postmaster decided on is read again right before, by its identity (pid
  // and start time): a lockfile that changed since is not obeyed (pass-3
  // finding R2 of #98), the same pid with another start time included.
  let again: LockfileState;
  try {
    again = readLockfileState(dataDir);
  } catch (err) {
    return unreadable(err, pid, false);
  }
  if (again.kind === 'absent') {
    return { state: 'absent', detail: `no postmaster claims ${dataDir}` };
  }
  if (again.kind !== 'claim' || !sameIdentity(again.claim, lock.claim)) {
    process.stderr.write(`PG_CTL_SKIPPED_LOCKFILE_MISMATCH decided=${pid}\n`);
    return {
      state: 'refused',
      pid,
      code: 'LOCKFILE_CHANGED',
      detail: `postmaster.pid no longer names the postmaster decided on (${describeIdentity(lock.claim)})`,
    };
  }

  let outcome: LaunchOutcome;
  try {
    outcome = await runStop(dataDir);
  } catch (err) {
    process.stderr.write(`PG_CTL_NOT_FOUND dataDir=${dataDir}\n`);
    return {
      state: 'refused',
      pid,
      code: 'PG_CTL_NOT_FOUND',
      detail: `pg_ctl could not be found (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (outcome.startError !== null) {
    process.stderr.write(`PG_CTL_STOP_FAILED error=${outcome.startError.message}\n`);
    return {
      state: 'refused',
      pid,
      code: 'PG_CTL_NOT_FOUND',
      detail: `pg_ctl could not be started (${outcome.startError.message})`,
    };
  }
  // After EVERY return of pg_ctl, the state read again gives the result, never
  // pg_ctl's code or words alone:
  //   exit 0 or pg_ctl's bound, then gone           → stopped
  //   non-zero before the bound, then gone          → absent: something else
  //     stopped it between the readings and pg_ctl (#1281: "PID file does not
  //     exist", "No server running"); its words are kept in the detail
  //   non-zero before the bound, still there        → refused PG_CTL_REFUSED
  //   exit 0 or pg_ctl's bound, still there         → read again until the
  //     budget runs out: stopped, or still-running
  //   a reading that fails                          → unknown, stop requested
  const refusedBeforeTheBound = !outcome.boundReached && outcome.exitCode !== 0;
  const words = outcome.text.trim().slice(-2000);
  const pgCtlSaid = `pg_ctl stop exited ${String(outcome.exitCode)}${words !== '' ? `: ${words}` : ''}`;
  try {
    if (refusedBeforeTheBound) {
      if (!isRunning(pid)) {
        return {
          state: 'absent',
          detail: `pid ${pid} had exited by the time pg_ctl ran, stopped by something else (${pgCtlSaid})`,
        };
      }
      process.stderr.write(`PG_CTL_STOP_FAILED exit=${String(outcome.exitCode)}\n`);
      return { state: 'refused', pid, code: 'PG_CTL_REFUSED', detail: pgCtlSaid };
    }
    for (;;) {
      if (!isRunning(pid)) return { state: 'stopped', pid };
      if (Date.now() >= deadline) return { state: 'still-running', pid, budgetMs };
      await new Promise((r) => setTimeout(r, Math.min(200, Math.max(1, deadline - Date.now()))));
    }
  } catch (err) {
    return unreadable(err, pid, true);
  }
}

/**
 * The password the role was created with on installs made before the
 * per-install password existed (SECRET-003, audit 2026-08-07), and, until
 * 2026-12-18, the one every NEW cluster was created with before `up` replaced
 * it. No cluster is created with it any more: `up` writes the install's own
 * password to config.json before the cluster exists. It is still known here
 * for one reason only: `ensureRolePassword` recognises a role that carries it
 * and moves that role to the install's password, or stops the start.
 * Defined in @nodal-agents/shared/nodal-config: the sandbox reads it too.
 */
export { LEGACY_PG_PASSWORD };

/** Postgres role name. Unchanged: rotating the role would orphan existing data. */
export const PG_USER = 'nodalai';

/** Database name. Same value as the role, historically. */
export const PG_DATABASE = 'nodalai';

/**
 * A session on the install's database, as the install's role with
 * `password`. It connects to the address the database is served on, the same
 * as `buildPgUrl`, and cannot be given another (`openAdminSession`). Not the
 * embedded-postgres package's client: loading that package's module would
 * install its signal hooks in the process (#1297).
 */
export function installSession(port: number, password: string, database: string): AdminSession {
  return openAdminSession({
    port,
    user: PG_USER,
    password,
    database,
  });
}

/** A Postgres identifier, quoted. */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Connection URL for the embedded cluster.
 *
 * The password is percent-encoded: a minted one is base64url and safe today, but
 * a hand-edited config.json could contain `@` or `:` and silently produce a URL
 * pointing at the wrong host.
 */
export function buildPgUrl(port: number, password: string): string {
  return `postgresql://${PG_USER}:${encodeURIComponent(password)}@127.0.0.1:${port}/${PG_DATABASE}`;
}

/**
 * The statement that sets the role's password, from its SCRAM-SHA-256
 * verifier, never from the password (#1282).
 *
 * ALTER ROLE takes no bind parameter for the password, so what it is given is
 * in the statement's text, and PostgreSQL writes the text of a statement that
 * fails to its log. Only the exact form `scramSha256Verifier` produces is
 * accepted (`isScramSha256Verifier`); anything else is refused here, before a
 * statement exists, and the value refused is not quoted in the error.
 */
export function rolePasswordStatement(verifier: string): string {
  if (!isScramSha256Verifier(verifier)) {
    throw new Error(
      'ROLE_PASSWORD_NOT_A_VERIFIER: a role password is only ever set from a SCRAM-SHA-256 ' +
        'verifier computed by Nodal; the value given is not one and was not sent',
    );
  }
  return `ALTER ROLE ${PG_USER} PASSWORD '${verifier}'`;
}

/** Why a start refused to go on: the role's password is not the install's. */
export type PostgresPasswordFailure =
  /** The role accepts neither the install's password nor the shipped one. */
  | 'EMBEDDED_POSTGRES_PASSWORD_REFUSED'
  /** The role is on the shipped password and could not be moved off it. */
  | 'EMBEDDED_POSTGRES_PASSWORD_NOT_SET'
  /** The login that answers the question failed for another reason. */
  | 'EMBEDDED_POSTGRES_PASSWORD_UNCHECKED';

export class EmbeddedPostgresPasswordError extends Error {
  readonly code: PostgresPasswordFailure;
  constructor(code: PostgresPasswordFailure, detail: string, cause?: unknown) {
    super(`${code}: ${detail}`, cause === undefined ? undefined : { cause });
    this.name = 'EmbeddedPostgresPasswordError';
    this.code = code;
  }
}

/** A session on the running cluster, as the install's role, with one password. */
export interface RoleSession {
  connect: () => Promise<void>;
  query: (sql: string) => Promise<unknown>;
  end: () => Promise<void>;
}

/** The driver's message, with its SQLSTATE when it carries one. */
function describeDbError(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const message = err instanceof Error && err.message ? err.message : String(err);
  return typeof code === 'string' ? `${message} (SQLSTATE ${code})` : message;
}

/**
 * Make the role answer to `password` — the install's, from config.json — or
 * refuse to go on. Runs on every start, right after the server answers and
 * before anything else uses it.
 *
 * A role can be in three states, and only three, because `up` writes the
 * install's password to config.json BEFORE it creates the cluster or moves the
 * role (apps/cli/src/commands/up.ts):
 *   · on the install's password ............... nothing to do;
 *   · on the shipped one (`LEGACY_PG_PASSWORD`)  a cluster created before the
 *     per-install password, or a start cut between writing config.json and
 *     ALTER ROLE: the role is moved, then the move is READ BACK by a new login;
 *   · on neither ............................... EMBEDDED_POSTGRES_PASSWORD_REFUSED.
 *
 * The move sends the password's SCRAM-SHA-256 verifier, never the password
 * (`rolePasswordStatement`, #1282). Nodal sends a verifier only for a password
 * it can answer for: one made of printable ASCII characters (U+0020 to U+007E).
 * The server normalises a password it receives with SASLprep before checking
 * it against a verifier (`scram_verify_plain_password`), and SASLprep leaves
 * pure ASCII as it is (`pg_saslprep`, src/common/saslprep.c); for any other
 * password, the verifier computed here may not be the one the server would
 * compute, and the role would be left on a password nothing opens. Such a
 * password is refused BEFORE the role is touched (NOT_SET, nothing changed).
 * The check sits right before the ALTER, after both logins: a role that
 * already accepts the password in config.json, whatever its characters, is
 * 'kept' and never reaches it.
 *
 * A move that fails, or that the read-back login refuses, is
 * EMBEDDED_POSTGRES_PASSWORD_NOT_SET, with the server's reason. Either error
 * stops the start: no caller goes on with the shipped password (invariant #4).
 * The CALLER stops the cluster (`startEmbeddedPostgres`). No error text
 * carries a password, its characters, or a verifier.
 *
 * `sessionAs` opens a session with a given password; injected so the decision
 * can be proven without a cluster.
 */
export async function ensureRolePassword(
  sessionAs: (password: string) => RoleSession,
  password: string,
): Promise<'kept' | 'replaced'> {
  const asInstall = sessionAs(password);
  try {
    await asInstall.connect();
    return 'kept';
  } catch (err) {
    if (!isPostgresAuthFailure(err)) {
      throw new EmbeddedPostgresPasswordError(
        'EMBEDDED_POSTGRES_PASSWORD_UNCHECKED',
        `could not log in to the database to check its password: ${describeDbError(err)}`,
        err,
      );
    }
  } finally {
    await asInstall.end().catch(() => {});
  }

  const asShipped = sessionAs(LEGACY_PG_PASSWORD);
  try {
    try {
      await asShipped.connect();
    } catch (err) {
      if (isPostgresAuthFailure(err)) {
        const code = (err as { code?: string }).code;
        throw new EmbeddedPostgresPasswordError(
          'EMBEDDED_POSTGRES_PASSWORD_REFUSED',
          `Postgres refused the connection: authentication failed (SQLSTATE ${code}). The ` +
            'role accepts neither the password in config.json nor the one the database was ' +
            'first created with. The cluster was stopped.',
          err,
        );
      }
      throw new EmbeddedPostgresPasswordError(
        'EMBEDDED_POSTGRES_PASSWORD_UNCHECKED',
        `could not log in to the database to check its password: ${describeDbError(err)}`,
        err,
      );
    }
    if (!isPrintableAscii(password)) {
      throw new EmbeddedPostgresPasswordError(
        'EMBEDDED_POSTGRES_PASSWORD_NOT_SET',
        'the database still has the password it was created with. The one in config.json ' +
          'holds characters outside printable ASCII, for which Nodal cannot compute what ' +
          'PostgreSQL stores, so nothing was changed. Remove `postgresPassword` from ' +
          'config.json for Nodal to create one, or write one of at least 16 printable ASCII ' +
          'characters. The cluster was stopped; nothing was started.',
      );
    }
    try {
      await asShipped.query(rolePasswordStatement(scramSha256Verifier(password)));
    } catch (err) {
      throw new EmbeddedPostgresPasswordError(
        'EMBEDDED_POSTGRES_PASSWORD_NOT_SET',
        'the database still has the password it was created with, and it could not be ' +
          `replaced by the one in config.json: ${describeDbError(err)}. The cluster was ` +
          'stopped; nothing was started.',
        err,
      );
    }
  } finally {
    await asShipped.end().catch(() => {});
  }

  // Read back, never inferred: ALTER ROLE returning is not the role accepting
  // the new password.
  const readBack = sessionAs(password);
  try {
    await readBack.connect();
  } catch (err) {
    throw new EmbeddedPostgresPasswordError(
      'EMBEDDED_POSTGRES_PASSWORD_NOT_SET',
      'ALTER ROLE returned, but the role still refuses the password in config.json: ' +
        `${describeDbError(err)}. The cluster was stopped; nothing was started.`,
      err,
    );
  } finally {
    await readBack.end().catch(() => {});
  }
  return 'replaced';
}

/**
 * The absolute path of the `pg_ctl` that ships with the embedded cluster — the
 * same binary that started it.
 *
 * Read by the package's own `binary.js` (`importEmbeddedPostgresBinaries`),
 * which picks the right `@embedded-postgres/<platform>` and hands back absolute
 * paths. Everything is checked rather than assumed: a layout that stops
 * exposing `pg_ctl` returns null here and the caller says so with a code.
 */
export async function resolvePgCtl(): Promise<string | null> {
  try {
    const pgCtl = (await importEmbeddedPostgresBinaries())?.pg_ctl;
    return typeof pgCtl === 'string' && existsSync(pgCtl) ? pgCtl : null;
  } catch {
    return null;
  }
}

/**
 * Where initdb works before its result becomes the data directory:
 * `<data dir>.creating-<12 lowercase hex>`, next to it (same volume, so the
 * rename is one step).
 */
const CREATING = '.creating-';
const creatingName = (dataDir: string): string =>
  `${dataDir}${CREATING}${randomBytes(6).toString('hex')}`;
/** The exact names `creatingName` gives, for the data directory named `base`. */
const isCreatingName = (base: string, name: string): boolean =>
  name.length === base.length + CREATING.length + 12 &&
  name.startsWith(base + CREATING) &&
  /^[0-9a-f]{12}$/.test(name.slice(base.length + CREATING.length));

/**
 * Remove what creations cut short left: the folders `createCluster` makes,
 * and only those. A name of exactly that form (`creatingName`), and a real
 * folder: not a file, not a link or a junction (never followed). Anything
 * else next to the data directory is somebody's and is left alone, whatever
 * its name starts with. No server ever runs in such a folder (a server starts
 * in the data directory, after the rename), so removing one never removes a
 * database anybody used. Called by `up` under its start lock: no creation is
 * in progress in this folder while it runs.
 */
export function removeUnfinishedCreations(dataDir: string): void {
  const parent = dirname(dataDir);
  const base = basename(dataDir);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const name of names.filter((n) => isCreatingName(base, n))) {
    const leftover = join(parent, name);
    const kind = lstatSync(leftover, { throwIfNoEntry: false });
    if (kind === undefined || !kind.isDirectory() || kind.isSymbolicLink()) continue;
    try {
      rmSync(leftover, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (err) {
      throw new Error(
        `EMBEDDED_POSTGRES_UNFINISHED_CREATION_NOT_REMOVED: ${leftover} is what a database ` +
          `creation cut short left, and it could not be removed (${(err as Error).message}). ` +
          'No database is in it. Delete that folder, then run again.',
        { cause: err },
      );
    }
  }
}

/**
 * The data directory, before a cluster is created in it: absent, or empty
 * (removed, so that the rename can take its place on every system). A data
 * directory that holds files but no `PG_VERSION` is not a database this
 * version created (it creates by rename), and it may be anything: an older
 * version's creation cut short, or files somebody put there. Nothing is
 * deleted; the start stops and says what to do (invariant #4).
 */
function clearForCreation(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  const entries = readdirSync(dataDir);
  if (entries.length === 0) {
    rmdirSync(dataDir);
    return;
  }
  throw new Error(
    `EMBEDDED_POSTGRES_DATA_DIR_UNFINISHED: ${dataDir} holds files but no database ` +
      '(it has no PG_VERSION). Nodal deletes nothing in it. If it is what an older version ' +
      'left when a database creation was cut short, and holds nothing you need, delete or ' +
      'move that folder, then run again: a new database is created there.',
  );
}

/**
 * Create the cluster whole: initdb in `<data dir>.creating-<random>`, then one
 * rename to the data directory. Until the rename the data directory does not
 * exist; after it, it is a complete cluster. A cut anywhere in between (a kill,
 * a power cut) leaves only the creating folder, which the next start removes.
 * initdb records no path inside the cluster, so the renamed folder is the
 * cluster it made. initdb is launched like every program of Postgres
 * (`postgres-launch.ts`).
 */
async function createCluster(
  bins: ClusterBinaries,
  dataDir: string,
  password: string,
  env: NodeJS.ProcessEnv,
  stopRequest: AbortSignal | null,
): Promise<void> {
  const staging = creatingName(dataDir);
  // Nothing is cleaned up here when initdb fails or is ended by a stop: a
  // creation that is killed runs no cleanup either, and the next start
  // removes what any of them left (removeUnfinishedCreations). One path.
  await initCluster({
    bins,
    dataDir: staging,
    user: PG_USER,
    password,
    env,
    ...(stopRequest !== null ? { end: stopRequest } : {}),
  });
  try {
    // A scanner or an indexer holding the new folder for a moment (Windows)
    // is waited out, within a bound; past it, the error is said below.
    // Limit: no test makes THIS move fail. The waiting is proven by
    // renameWithRetry's own tests (an injected refusal, and a real file held
    // by another process on Windows); none of four real holds of a folder
    // tried on Windows made its rename fail. The error below is not proven
    // by a test (backlog of #1251).
    renameWithRetry(staging, dataDir);
  } catch (err) {
    throw new Error(
      `EMBEDDED_POSTGRES_CREATION_NOT_PLACED: the new database was created in ${staging} ` +
        `but could not be moved to ${dataDir} (${(err as Error).message}). The next start ` +
        'removes it and creates the database again.',
      { cause: err },
    );
  }
}

/**
 * The identity of the postmaster a start has just begun, read in
 * `postmaster.pid` after `pg_ctl start -w` returned. A lockfile that does not
 * give it whole (pid and start time) is an error, never a stop by pid alone:
 * the pid by itself is not an identity (`sameIdentity`).
 */
export function startedIdentity(dataDir: string): LockfileClaim {
  const state = readLockfileState(dataDir);
  if (state.kind === 'claim' && state.claim.startedAtSeconds !== null) return state.claim;
  const found =
    state.kind === 'absent'
      ? 'there is no such file'
      : state.kind === 'no-pid'
        ? 'it names no pid'
        : state.kind === 'foreign-dir'
          ? `it names another folder, ${state.recorded}`
          : `it names pid ${state.claim.pid} and no start time`;
  throw new Error(
    `EMBEDDED_POSTGRES_UNIDENTIFIED: pg_ctl started the database, but ${join(dataDir, 'postmaster.pid')} ` +
      `does not name its postmaster with a pid and a start time: ${found}`,
  );
}

/**
 * What a failed start adds to its text: on Windows, after a crash, the one
 * FATAL that no wait ever clears gets a line saying what to do about it.
 * Anything else adds nothing.
 */
export function startFailureHint(message: string): string {
  return /pre-existing shared memory block/.test(message)
    ? '\n  → A previous Postgres crashed without releasing its Windows shared-memory ' +
        'block. Reboot the machine to clear the orphan kernel object, then retry. ' +
        'No data is lost; pg-data is preserved.'
    : '';
}

/**
 * What `up` gives a start it asks to stop (`AbortController.abort(reason)`):
 * when the stop must be over, counted from the signal that asked for it.
 */
export interface StopRequest {
  deadline: number;
}

/** When a stop asked through `request` must be over; a full budget from now when none was. */
function stopDeadline(request: AbortSignal | null): number {
  const reason: unknown = request?.aborted === true ? request.reason : undefined;
  const deadline = (reason as Partial<StopRequest> | undefined)?.deadline;
  return typeof deadline === 'number' ? deadline : Date.now() + CLUSTER_STOP_BUDGET_MS;
}

/** A signal that fires at the stop's deadline, once `request` has fired. */
function atStopDeadline(request: AbortSignal): AbortSignal {
  const at = new AbortController();
  const arm = (): void => {
    setTimeout(() => at.abort(), Math.max(0, stopDeadline(request) - Date.now())).unref();
  };
  if (request.aborted) arm();
  else request.addEventListener('abort', arm, { once: true });
  return at.signal;
}

const PGVECTOR_WARNING =
  '\x1b[33m[nodalai] pgvector extension not available — semantic memory search disabled.\n' +
  '  To enable: install pgvector (Mac: brew install pgvector; Win: see README).\n' +
  '  Continuing in keyword-only memory mode (vector columns rewritten to text).\x1b[0m\n';

/**
 * What a start does on its cluster once `pg_ctl start` has returned, in this
 * order: the role answers to `password`, or the start stops there
 * (`ensureRolePassword`, before any caller gets a URL); the database is
 * created when missing; pgvector is tried, and said when it is not there.
 *
 * A stop asked (`stopAsked`) is read before each step and after the last: the
 * start stops there, through `stopStarted` (the cluster by its identity), and
 * throws EMBEDDED_POSTGRES_START_STOPPED carrying that stop's state. No later
 * step is launched. A step that failed while a stop was asked says nothing of
 * its own: it failed because of that stop. A step in flight is not
 * interrupted: it is waited for, or left to the process's exit (`up`'s
 * shutdown bounds that wait, `databaseAtShutdown`).
 *
 * Sessions are injected so this can be proven without a cluster.
 */
export async function prepareStartedCluster(deps: {
  password: string;
  session: (password: string, database: string) => RoleSession;
  stopAsked: () => boolean;
  stopStarted: () => Promise<StopResult>;
  warn: (text: string) => void;
}): Promise<{ passwordReplaced: boolean; vectorAvailable: boolean }> {
  const stopIfAsked = async (): Promise<void> => {
    if (!deps.stopAsked()) return;
    throw withDatabaseState(
      startStoppedError('the database was starting; it was started, then stopped'),
      await deps.stopStarted(),
    );
  };

  await stopIfAsked();
  let passwordReplaced: boolean;
  try {
    passwordReplaced =
      (await ensureRolePassword((pw) => deps.session(pw, 'postgres'), deps.password)) ===
      'replaced';
  } catch (err) {
    await stopIfAsked();
    throw withDatabaseState(err, await deps.stopStarted());
  }

  await stopIfAsked();
  const admin = deps.session(deps.password, 'postgres');
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${quoteIdentifier(PG_DATABASE)}`);
  } catch {
    // Database already exists — ignore
  } finally {
    await admin.end().catch(() => {});
  }

  await stopIfAsked();
  let vectorAvailable = false;
  const client = deps.session(deps.password, PG_DATABASE);
  try {
    await client.connect();
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    vectorAvailable = true;
  } catch {
    if (!deps.stopAsked()) deps.warn(PGVECTOR_WARNING);
  } finally {
    await client.end().catch(() => {});
  }

  await stopIfAsked();
  return { passwordReplaced, vectorAvailable };
}

/** The binaries of the cluster, once their folder was asked for `dataDir`. */
export interface CheckedClusterBinaries {
  readonly bins: ClusterBinaries;
  readonly dataDir: string;
}

/**
 * The binaries a start of `dataDir` launches, their folder refused first when
 * its programs cannot be launched from it or the shell would rewrite it
 * (`refuseBinaryFolder`), at the moment the start is at: a creation when
 * `dataDir` holds no cluster yet, a start otherwise. Writes nothing: `up` asks
 * it before its start lock, its home and its config, so a refusal leaves
 * nothing behind.
 */
export async function checkedClusterBinaries(dataDir: string): Promise<CheckedClusterBinaries> {
  const bins = await clusterBinaries();
  const moment = existsSync(join(dataDir, 'PG_VERSION')) ? 'start' : 'create';
  await refuseBinaryFolder(bins.bin, launchEnv(dataDir), moment);
  return { bins, dataDir };
}

/**
 * Start the embedded cluster of `dataDir`, creating it first when it does not
 * exist, and hand back its URL and its one stop.
 *
 * Root is refused by its caller, `withStartedDatabase`, before anything is
 * written (`refuseRoot`, #1277). Then, in this order, and nothing is created
 * or launched before the refusal of the folder:
 *   1. root: refused before this is called;
 *   2. the folder of the binaries is refused when its programs cannot be
 *      launched from it or the system shell would rewrite it (#1279;
 *      `checkedClusterBinaries`): asked once, by `up` before it writes
 *      anything (passed in as `checked`), or here, before the first program
 *      this start launches, with the environment every launch gets;
 *   3. a missing cluster is created whole (`createCluster`);
 *   4. the logging settings are written (issue #111), a stale lockfile is
 *      removed, and the cluster is started by `pg_ctl start -w`
 *      (`startCluster`). A failed start shows what Postgres wrote for THIS
 *      start, captured before any statement is sent: what the server writes
 *      about a later statement is never part of it;
 *   5. the identity of the postmaster it began is read (`startedIdentity`):
 *      the handle's stop reaches that postmaster and no other;
 *   6. the role answers to `password` (`ensureRolePassword`), the database
 *      exists, pgvector is tried.
 * Any failure after a launch stops the cluster (`stopCluster`) and adds the
 * state it was left in to the original text (`withDatabaseState`).
 *
 * A stop asked through `stopRequest` (a signal reached `up`) ends the start,
 * and the start stops what it launched, by that same path, within the
 * request's deadline (`StopRequest`):
 *   · initdb is ended at once, through its handle: no server runs in its
 *     folder, which the next start removes (`removeUnfinishedCreations`);
 *   · `pg_ctl start` is waited for, up to the deadline: once it has returned,
 *     the postmaster it launched has claimed its folder and `stopCluster`
 *     finds it. Ended earlier, pg_ctl could leave a postmaster that had not
 *     claimed it yet, which no reading would find;
 *   · a start that has returned from pg_ctl stops its postmaster by its
 *     identity before its next step and before handing anything back
 *     (`prepareStartedCluster`).
 * Each ends in an EMBEDDED_POSTGRES_START_STOPPED error, carrying the state
 * of the database when a launch happened (`databaseStateOf`).
 */
export async function startEmbeddedPostgres(
  dataDir: string = PG_DATA_DIR,
  port: number = 25432,
  // No default: a cluster is created with this password, and on every start
  // the role is made to answer to it (`ensureRolePassword`). The caller holds
  // it — `up` reads it from config.json, where it was written BEFORE initdb.
  password: string,
  // Derived from the data directory, one subdirectory per cluster: the file
  // name is a day and a day name is TRUNCATED when it comes round, so two
  // clusters sharing one directory would blank each other's crash history
  // (review pass 2 of #114). Still overridable, so a test can start a cluster
  // without writing into the user's own `~/.nodalai/logs/`.
  logDirectory: string = postgresLogDirFor(dataDir),
  stopRequest: AbortSignal | null = null,
  // The binaries already checked for this data directory, by a caller that
  // asks before it writes anything (`up`): asked here otherwise. Either way the
  // folder is asked once, before the first launch.
  checked: CheckedClusterBinaries | null = null,
): Promise<PostgresHandle> {
  const stopAsked = (): boolean => stopRequest?.aborted === true;
  // What a stop of this start may take: what remains of the request's
  // deadline once one was made, the full budget otherwise.
  const stopBudget = (): number => Math.max(0, stopDeadline(stopRequest) - Date.now());
  if (checked !== null && checked.dataDir !== dataDir) {
    throw new Error(
      `EMBEDDED_POSTGRES_BINARIES_CHECKED_ELSEWHERE: the binaries were checked for ${checked.dataDir}, not ${dataDir}`,
    );
  }
  const { bins } = checked ?? (await checkedClusterBinaries(dataDir));
  const env = launchEnv(dataDir);
  // A cluster already exists when the data directory has its PG_VERSION: this
  // version creates the data directory whole, by rename (createCluster).
  const alreadyInitialised = existsSync(join(dataDir, 'PG_VERSION'));

  let started = false;
  // The postmaster this start began, as `postmaster.pid` names it once
  // `pg_ctl start -w` has returned: what the handle stops, and nothing else.
  let identity: LockfileClaim;
  try {
    if (!alreadyInitialised) {
      // What a cut creation left is removed, and a data directory holding
      // files but no cluster stops the start, deleting nothing.
      removeUnfinishedCreations(dataDir);
      clearForCreation(dataDir);
      await createCluster(bins, dataDir, password, env, stopRequest);
    }
    // The cluster keeps its OWN log from here on (issue #111). Written after
    // initdb — the data directory does not exist before it — and before every
    // start, not once, so a cluster created by an older version gets it too.
    applyPostgresLoggingConfig(dataDir, logDirectory);
    // A stale postmaster.pid (its pid is dead) stops Postgres from starting.
    clearStalePostmasterPid(dataDir);
    if (stopAsked()) throw startStoppedError('the database was about to start; it was not started');
    started = true;
    await startCluster({
      bins,
      dataDir,
      port,
      logDirectory,
      env,
      ...(stopRequest !== null ? { end: atStopDeadline(stopRequest) } : {}),
    });
    identity = startedIdentity(dataDir);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : String(err);
    const failed = new Error(
      `Postgres ${alreadyInitialised ? 'start' : 'init+start'} failed: ${message}${startFailureHint(message)}`,
      { cause: err },
    );
    // pg_ctl can give up waiting while the server is still coming up: it is
    // stopped, and the text says what it was left as. Intention: whatever runs
    // in the folder. The postmaster could not be identified, and this start
    // holds the start lock, so no other start can have put one there.
    if (started) throw withDatabaseState(failed, await stopCluster(dataDir, stopBudget()));
    throw failed;
  }

  // The role answers to `password`, the database exists, pgvector is tried,
  // a stop asked on the way stopping the start there.
  const { passwordReplaced, vectorAvailable } = await prepareStartedCluster({
    password,
    session: (pw, database) => installSession(port, pw, database),
    stopAsked,
    // Intention: the cluster this start began.
    stopStarted: () => stopCluster(dataDir, stopBudget(), {}, identity),
    warn: (text) => process.stderr.write(text),
  });
  const url = buildPgUrl(port, password);

  return {
    url,
    vectorAvailable,
    passwordReplaced,
    // Intention: the cluster this start began, never the next one of the folder.
    stop: (budgetMs = CLUSTER_STOP_BUDGET_MS) => stopCluster(dataDir, budgetMs, {}, identity),
  };
}

/**
 * Is this connection error an AUTHENTICATION refusal rather than "not ready
 * yet"?
 *
 * The distinction is the whole of issue #114's third review finding. Once
 * `logging_collector` is on the package's own promise never settles, so the
 * `resolvedItself` branch below — the one that used to catch "the cluster is up
 * but the probe is refused" — never runs. A wrong password therefore looked
 * exactly like a cluster still starting: the poll retried it every 500ms for
 * 180 SECONDS and then threw a message about readiness, leaving a live
 * postmaster nobody had a handle on.
 *
 * SQLSTATE class 28 is `invalid_authorization_specification` — 28000, and 28P01
 * for a bad password. Those never become true by waiting, so the wait ends on
 * the first one: the server answered, and `ensureRolePassword` judges the
 * password. Nothing else ends the wait early: a class this poll does not recognise stays a retry, because
 * the cost of retrying a real startup error is one deadline, and the cost of
 * giving up on a cluster that WAS coming up is a failed boot.
 */
export function isPostgresAuthFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code.length === 5 && code.startsWith('28');
}

// ─── Drizzle migrations ───────────────────────────────────────────────────────

/**
 * Run Drizzle migrations against the given database URL.
 * Delegates to @nodal-agents/db/migrate to respect the architecture rule:
 * only packages/db may import drizzle-orm or postgres directly.
 *
 * @param patchVectorAsText when true, rewrite `vector(N)` columns to `text`
 *   in migration SQL — used when pgvector wasn't loaded (keyword-only mode).
 */
export async function runMigrations(
  databaseUrl: string,
  opts: { patchVectorAsText?: boolean } = {},
): Promise<void> {
  const { runMigrations: migrate } = await import('@nodal-agents/db/migrate');
  await migrate(databaseUrl, opts);
}

/**
 * Les migrations que le journal annonce et que cette base n'a jamais reçues.
 *
 * Le migrateur de drizzle saute en silence une migration mergée après une
 * plus récente (issue #298) ; c'est ce contrôle qui le dit. La règle et sa
 * raison vivent dans `@nodal-agents/db/migrate` — seul `packages/db` importe
 * le pilote Postgres.
 */
export async function findMigrationGaps(
  databaseUrl: string,
  opts: { patchVectorAsText?: boolean } = {},
): Promise<{ idx: number; tag: string; when: number }[]> {
  const { findMigrationGaps: chercher } = await import('@nodal-agents/db/migrate');
  return chercher(databaseUrl, opts);
}

/** Applique les migrations manquantes, dans l'ordre du journal. Rend la liste. */
export async function repairMigrations(
  databaseUrl: string,
  opts: { patchVectorAsText?: boolean } = {},
): Promise<{ idx: number; tag: string; when: number }[]> {
  const { repairMigrations: reparer } = await import('@nodal-agents/db/migrate');
  return reparer(databaseUrl, opts);
}
