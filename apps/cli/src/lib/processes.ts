// processes.ts — spawn runner and web as child processes

import { execa, type Options, type ResultPromise } from 'execa';
import {
  loopbackTwinExitReason,
  type LoopbackTwinExitReason,
} from '@nodal-agents/shared/loopback-twin';
import {
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
  type WriteStream,
} from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'node:url';
import { processNotGone } from '@nodal-agents/shared/process-state';
import { descendantsOf, type WalkRoot } from '@nodal-agents/shared/process-tree';
import { PID_DIR, LOG_DIR, CONFIG_DIR } from './config.ts';
import { rotateLogIfNeeded } from './log-rotation.ts';
import { installProof } from './install-proof.ts';
import { childProcessEnv, type ChildEnv } from './env.ts';
import { startOutliving } from './outliving.ts';
import { runWindowsPowerShell } from './windows-powershell.ts';
import {
  confirmRecordedPid,
  confirmTree,
  formatRefusal,
  type LiveProcess,
  type RecordedProcess,
} from './pid-confirm.ts';

/** A snapshot row as `pid-confirm` wants it. A row with no name is still a row. */
function asLiveRecord(rec: ProcessRecord): LiveProcess {
  return { pid: rec.pid, startedAt: rec.startedAt, name: rec.name ?? '' };
}

/** The same, for a row that may be absent. */
function asLive(rec: ProcessRecord | undefined): LiveProcess | undefined {
  return rec === undefined ? undefined : asLiveRecord(rec);
}

export type SpawnResult = ResultPromise;

/**
 * Kill a spawned child process and ALL of its descendants.
 *
 * Why this exists: on Windows, spawning .CMD files goes through cmd.exe →
 * node.exe → app. A bare `child.kill('SIGTERM')` only terminates cmd.exe;
 * node.exe (the actual server) survives, keeps the listener port held, and
 * the next `nodal-agents up` fails because :3001 is taken by an orphan.
 *
 * Uses `taskkill /T /F` on Windows to wipe the whole process tree by PID.
 * On Unix-likes the existing SIGTERM-then-SIGKILL escalation works because
 * we don't have the cmd.exe wrapper layer.
 */
/** How a started process ended, as its ChildProcess says it. */
export interface ProcessEnd {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
}

/**
 * Whether a process this CLI started has ended: the ONE test, used wherever a
 * handle is judged (#844, #1274). Node sets `exitCode` OR `signalCode` in the
 * exit callback, just before it closes the process handle: while both are null
 * the handle is open and the process number cannot have been given to anyone
 * else. A process ended by a signal has no exit code.
 */
export function hasExited(child: ProcessEnd): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export async function killProcessTree(child: ResultPromise): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  // The handle, whether its process has exited, and the identity this start
  // recorded for it: the date its descendants are walked from once it has
  // (#844). `exitCode` and `signalCode` are the ChildProcess's own (execa
  // returns the spawned ChildProcess), read by `hasExited`.
  const exited = hasExited(child);
  await killPidTree(pid, undefined, { handle: recordedRoot(readPids(), pid), exited });
}

/**
 * Same escalation as `killProcessTree`, driven by a bare PID rather than a live
 * child handle.
 *
 * `nodal-agents down` needs exactly this: after `up --detach` the CLI that
 * spawned the services is long gone, so all `down` has is the number in
 * ~/.nodalai/pids/processes.json. It used to `process.kill(pid,'SIGTERM')`,
 * which on Windows terminates ONLY that pid — and in dev layout that pid is the
 * cmd.exe wrapper around the .CMD launcher, so node.exe survived it, kept :3000
 * held, and the next `up` failed on a port it had just been told was free. Kill
 * the tree instead, on both platforms.
 */
/**
 * How long a snapshot may take before we give up on it.
 *
 * Generous on purpose, and that is a correction. An earlier 6s budget was
 * chosen to keep shutdowns snappy — a defensible goal, arrived at by measuring
 * ~0.5s on a warm developer machine. It was wrong: the same call runs past 5s
 * on a cold CI runner, so the budget sat right on the edge, expired, and
 * returned an EMPTY table. The protection then switched itself off, silently,
 * on precisely the slow and loaded machines where stranded processes actually
 * happen. A slower stop is a far smaller cost than a guard that quietly stops
 * guarding.
 */
const SNAPSHOT_BUDGET_MS = 20_000;

/**
 * The short budget used on the shutdown path, where waiting is felt.
 *
 * Affordable only because it is no longer the sole line of defence: anything a
 * hurried walk misses is caught by `sweepRecordedChildren`, working from the
 * tree recorded at startup. Before that record existed, cutting this short
 * meant losing the process for good.
 *
 * Used ONLY for a reading whose failure refuses nothing (#1046): the tree walk
 * of a live handle, which proceeds unconfirmed when the table is silent, and
 * the members' second look, which falls back on the reading already held. A
 * reading that a refusal depends on is taken once, with `SNAPSHOT_BUDGET_MS`,
 * by the caller — see `ProcessReading`. Until #1046 `killPidTree` took its own
 * reading at this budget for a RECORDED pid too, and on a machine where the
 * table needs 11 s to answer, a pid that `down` had just identified was refused
 * because the second, shorter look timed out.
 */
const SHUTDOWN_SNAPSHOT_BUDGET_MS = 6_000;

/**
 * The process table as ONE shutdown knows it (#1046).
 *
 * `down` and `up`'s orphan cleanup read the table once, confirm their recorded
 * pids on that reading, and then hand the pids to `killPidTree`. The kill used
 * to read the table again, with a shorter budget; when that second look timed
 * out, the identification the first one had just made was thrown away and the
 * pid was refused (`TABLE_UNREADABLE`). One shutdown now holds one reading, and
 * three rules decide what it may vouch for:
 *
 *   1. It is taken ONCE, with the full budget, before anything is signalled —
 *      so every root still has its whole tree in it, as `killPidTree` needs to
 *      catch the workers `/T` misses (CLI-03).
 *   2. A later reading that ANSWERS replaces it: fresher is never worse. A later
 *      reading that does NOT answer changes nothing: a look that failed proves
 *      nothing, and certainly does not unprove what an earlier one saw.
 *   3. Every pid this shutdown signals, or finds already dead, is struck from
 *      it. A number that is free is never vouched for by a reading taken before
 *      it was freed: Windows hands a freed number to the next process that asks,
 *      and a later lookup must find nothing (`PID_GONE`), not the old row.
 *
 *   4. A ROOT is judged on a look taken after this shutdown's last signal
 *      (`lookBeforeJudgingRoot`, review pass 1 of #1046). Once anything has
 *      been signalled, the held reading is older than the earlier kills, and
 *      in that time a recorded service can exit on its own and Windows can
 *      hand its number to a stranger — whose tree `/T` would then take, a
 *      `postgres.exe` started meanwhile included. So the next root first takes
 *      one look at the shutdown budget: when it answers, the root is judged on
 *      it and a reused number is refused (`PID_RECYCLED`, `BINARY_CHANGED`),
 *      exactly as the second reading inside `killPidTree` used to. One look per
 *      signal, not per call: `down` and `up` judge a root before handing it to
 *      `killPidTree`, which judges it again, and both see the same look.
 *
 * HOW OLD the reading a root is judged on can be. When nothing has been
 * signalled since it was taken: as old as the gap between that reading and the
 * kill, the window the code before #1046 had between `killPidTree`'s own
 * reading and its `taskkill`. When the look of rule 4 answered: the same. When
 * it did NOT answer: as old as the last reading of this shutdown that answered,
 * which is at most the whole shutdown so far. Rule 3 keeps every pid this
 * shutdown signalled out of it; what remains is a process this shutdown never
 * touched exiting on its own in that time and its number being reused. That
 * risk is accepted ONLY when the table will not answer: the alternative is to
 * refuse every pid the first reading identified, which is the defect #1046
 * fixed — a `down` on a slow machine that stops nothing. A pid is not a
 * handle; on Windows this is the floor.
 *
 * `answered` is kept apart from the table's size on purpose: rule 3 removes
 * rows, and a reading emptied by its own strikes is still a reading that
 * answered, not a table that never did.
 */
export class ProcessReading {
  private constructor(
    private table: Map<number, ProcessRecord>,
    private everAnswered: boolean,
  ) {}

  /** The one reading a shutdown takes, with the full budget. */
  static async take(): Promise<ProcessReading> {
    return ProcessReading.of(await processSnapshotWin(SNAPSHOT_BUDGET_MS));
  }

  /** A reading made of rows already in hand. Empty means the table did not answer. */
  static of(table: Map<number, ProcessRecord>): ProcessReading {
    return new ProcessReading(new Map(table), table.size > 0);
  }

  /** Whether any reading of this shutdown answered. */
  get answered(): boolean {
    return this.everAnswered;
  }

  /** The row for `pid`, or undefined when the reading does not list it (any longer). */
  get(pid: number): ProcessRecord | undefined {
    return this.table.get(pid);
  }

  /**
   * Every descendant of `root` in this reading, `root` excluded, by the one
   * parentage rule (`@nodal-agents/shared/process-tree`, #844).
   */
  descendantsOf(root: number | WalkRoot): ProcessRecord[] {
    return descendantsOf(this.table, root);
  }

  /**
   * A later look (rule 2). True when it answered and now stands in for the
   * reading held; false when it did not, and nothing was changed.
   */
  async refresh(timeoutMs: number): Promise<boolean> {
    // Any look, answered or not, is the look rule 4 asks for: a look that timed
    // out is not asked again until something else is signalled.
    this.lookDue = false;
    const fresh = await processSnapshotWin(timeoutMs);
    if (fresh.size === 0) return false;
    this.table = fresh;
    this.everAnswered = true;
    return true;
  }

  /**
   * Rule 4: before a root is judged, one fresh look if this shutdown has
   * signalled anything since its last look. The root is judged on that look
   * when it answers, on the reading held when it does not (rule 2).
   */
  async lookBeforeJudgingRoot(): Promise<void> {
    if (this.lookDue) await this.refresh(SHUTDOWN_SNAPSHOT_BUDGET_MS);
  }

  /** Rule 3: these pids were signalled, or found dead, by this shutdown; vouch for them no more. */
  forget(pids: Iterable<number>): void {
    for (const pid of pids) {
      this.table.delete(pid);
      this.lookDue = true;
    }
  }

  /** Something was signalled since the last look (rule 4). */
  private lookDue = false;
}

/** One process as WMI reports it. `startedAt` is CreationDate in .NET ticks. */
export interface ProcessRecord {
  pid: number;
  ppid: number;
  startedAt: string;
  /**
   * The executable name, e.g. `node.exe`.
   *
   * Added for #100. A creation tick tells one GENERATION of a pid from the
   * next, which is enough to catch an ordinary recycled number — but it says
   * nothing about what the number now IS, and the kill that actually hurts is
   * the one aimed at a foreign `postgres.exe`. The tick and the name answer two
   * different questions and neither replaces the other.
   *
   * Optional in the type because a pid file written before #100 carries records
   * without it; `confirmRecordedPid` treats a missing recorded name as one less
   * proof, never as a pass.
   */
  name?: string;
}

/**
 * The whole Windows process table in one WMI call: pid, parent pid, and the
 * creation timestamp.
 *
 * `startedAt` is what makes a PID safe to act on later. Windows recycles PIDs,
 * so a number recorded minutes ago may name a completely different process by
 * the time we use it — and killing it would mean killing a stranger's work.
 * The creation tick is effectively an identity: same pid AND same tick is the
 * same process, no exception.
 *
 * Returns an empty map on any failure. This exists to catch stragglers, never
 * to block a shutdown.
 */
export async function processSnapshotWin(
  timeoutMs: number = SNAPSHOT_BUDGET_MS,
): Promise<Map<number, ProcessRecord>> {
  if (process.platform !== 'win32') return new Map();

  // Concurrent callers share one reading instead of racing for it.
  //
  // Not a cache — the promise is released the moment it settles, so a later
  // call always takes a fresh reading. That distinction is the whole safety
  // argument: a stored snapshot could name a pid Windows has since recycled,
  // whereas callers joined to the SAME in-flight call all see one instant. The
  // one reading a shutdown keeps on purpose is `ProcessReading`, and its rules
  // say what it may vouch for once kills have begun.
  //
  // It exists because the enumeration is expensive and does not parallelise:
  // several at once on a two-core machine throttle each other until they all
  // time out, which is exactly how Windows CI failed on 2026-08-21 — a dozen
  // calls, every one expiring, each returning an empty table.
  if (!inFlightSnapshot) {
    inFlightSnapshot = readProcessTableWin(timeoutMs).finally(() => {
      inFlightSnapshot = null;
    });
  }
  return inFlightSnapshot;
}

let inFlightSnapshot: Promise<Map<number, ProcessRecord>> | null = null;

async function readProcessTableWin(timeoutMs: number): Promise<Map<number, ProcessRecord>> {
  const out = new Map<number, ProcessRecord>();

  const fail = (reason: string): Map<number, ProcessRecord> => {
    lastSnapshotFailure = reason;
    process.stderr.write(
      `\x1b[33m[nodalai] Could not read the process table (${reason}) — falling back to a\n` +
        '  plain tree kill. A background worker may survive; the next start cleans up\n' +
        '  what it recorded, so this costs a message, not a stuck port.\x1b[0m\n',
    );
    return out;
  };

  const attempts: string[] = [];
  for (const query of PROCESS_TABLE_QUERIES) {
    let rows: string;
    try {
      // Through the one helper, whose first statement pins module discovery
      // to the system modules: without it, a caller with no PSModulePath made
      // every read here time out on a machine with many modules (#1057).
      const { stdout, stderr, exitCode, timedOut } = await runWindowsPowerShell(
        query.command,
        timeoutMs,
      );
      if (timedOut) {
        attempts.push(`${query.name}: timed out after ${timeoutMs}ms`);
        continue;
      }
      if (exitCode !== 0) {
        // Reported, never swallowed. Twice on 2026-08-21 an empty table was
        // read as a timeout, because nothing else was available to read — and
        // each guess cost a full CI cycle. WHY it failed travels with it now.
        attempts.push(
          `${query.name}: exited ${exitCode} — ${stderr.trim().split('\n')[0] ?? 'no stderr'}`,
        );
        continue;
      }
      rows = stdout;
    } catch (err) {
      attempts.push(`${query.name}: spawn failed — ${String(err).split('\n')[0]}`);
      continue;
    }

    for (const line of rows.split(/\r?\n/)) {
      // Split on an explicit delimiter, never on whitespace. A missing field —
      // `Parent.Id` is empty for any process we may not inspect — collapses
      // under a whitespace split, and the creation tick then slides into the
      // parent column. That does not produce an empty tree; it produces a
      // WRONG one, which is the failure mode worth fearing here: this list
      // decides what gets killed.
      const parts = line.trim().split('|');
      if (parts.length !== 4) continue;
      const pid = Number.parseInt(parts[0] ?? '', 10);
      const ppid = Number.parseInt(parts[1] ?? '', 10);
      const startedAt = (parts[2] ?? '').trim();
      // The executable name comes LAST, after the three numbers, for the same
      // reason the command line does in `orphans.ts`: it is the field most
      // likely to surprise the split, so nothing sits behind it.
      const name = (parts[3] ?? '').trim();
      // No parent and no creation time means the row cannot serve either
      // purpose — walking the tree, or proving identity before a kill.
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || startedAt === '') continue;
      out.set(pid, { pid, ppid, startedAt, name });
    }

    if (out.size > 0) {
      lastSnapshotFailure = null;
      return out;
    }
    attempts.push(`${query.name}: exited 0 but produced no usable rows`);
  }

  return fail(attempts.join(' | '));
}

/**
 * Two independent ways to read the process table, tried in order.
 *
 * They share no machinery on purpose. The CIM query is the better source — it
 * sees every process and reports a precise creation time — but it depends on
 * the WMI service, which a locked-down or freshly-booted machine may not have
 * ready. `Get-Process` reaches the same information through a different path
 * that needs no WMI at all, at the cost of skipping processes we lack rights to
 * inspect. Ours are never among those.
 *
 * A single source that fails takes every guard built on it down with it, and
 * silently: an empty table looks exactly like a machine with nothing to clean.
 */
const PROCESS_TABLE_QUERIES = [
  {
    name: 'Get-CimInstance',
    // -Property keeps WMI from materialising every column of every process.
    command:
      'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ' +
      'ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CreationDate.Ticks)|$($_.Name)" }',
  },
  {
    name: 'Get-WmiObject',
    // The legacy WMI cmdlet, still present in Windows PowerShell 5.1 — which is
    // what `powershell` resolves to on every machine this ships to. It reaches
    // the same data over the older DCOM path rather than the CIM/WSMan one, so
    // it can answer when Get-CimInstance cannot.
    //
    // ConvertToDateTime is not decoration: raw CreationDate here is a WMI
    // datetime string, and recording a process under one format while verifying
    // it under another would never match. The sweep would then quietly stop
    // killing anything — safe, and useless. Both queries emit the same ticks,
    // verified equal digit for digit on 2026-08-21.
    //
    // (The obvious alternative, Get-Process | $_.Parent, was tried first and
    // does not exist before PowerShell 6. It returned empty parents for every
    // row, which the parser correctly discarded.)
    command:
      'Get-WmiObject Win32_Process | ForEach-Object { ' +
      '"$($_.ProcessId)|$($_.ParentProcessId)|' +
      '$($_.ConvertToDateTime($_.CreationDate).Ticks)|$($_.Name)" }',
  },
] as const;

/**
 * Why the last `processSnapshotWin` came back empty, or null if it succeeded.
 *
 * Exists so a test can report the CAUSE rather than just the consequence. An
 * assertion that only says "the table was empty" sends the reader guessing —
 * timeout? missing binary? blocked query? — and each guess costs a CI cycle.
 */
export let lastSnapshotFailure: string | null = null;

/**
 * The postgres pids this install can PROVE are its own, asked of the one place
 * that decides (`postgresProcessesForDataDir`, the rule #98 arrived at).
 *
 * Reached by dynamic import rather than a top-level one so the module graph
 * stays a line — `postgres.ts` is the heavier module and nothing here needs it
 * unless a kill is actually about to happen.
 */
async function ownedPostgres(): Promise<ReadonlySet<number>> {
  const { postgresProcessesForDataDir } = await import('./postgres.ts');
  return new Set((await postgresProcessesForDataDir()).owned);
}

/**
 * The same, but only when there is actually a Postgres to arbitrate.
 *
 * The probe is a PowerShell CIM query: ~0.5s warm, ten seconds on a machine
 * that will not answer. Asking it on every shutdown — the first shape of this
 * fix — put that on the critical path of every `killPidTree`, and the GitHub
 * Windows runner, which cannot enumerate its process table at all, timed out a
 * `detach.test.ts` case that had never been near a database.
 *
 * Nothing is lost by asking late: the question only ever decides the fate of a
 * `postgres.exe`, so where there is none in the reading, the empty answer is
 * the correct one and it is free.
 */
async function ownedPostgresIfAnyInvolved(
  candidates: readonly { name?: string }[],
): Promise<ReadonlySet<number>> {
  const EMPTY: ReadonlySet<number> = new Set();
  const anyPostgres = candidates.some((c) => (c.name ?? '').toLowerCase() === 'postgres.exe');
  return anyPostgres ? await ownedPostgres() : EMPTY;
}

/**
 * Root refusals that stop the ROOT from being signalled, whoever asked.
 *
 * `PID_GONE` is not among them — there is nothing left to signal, which is not
 * a refusal to report. `IDENTITY_NOT_RECORDED` is not here either, because it
 * means two different things depending on who asked; `vetoesRoot` below is
 * where that is decided.
 */
const ROOT_KILL_VETO: ReadonlySet<string> = new Set([
  'FOREIGN_POSTGRES',
  'BINARY_CHANGED',
  'PID_RECYCLED',
]);

/**
 * May this root be signalled, given who asked?
 *
 * `IDENTITY_NOT_RECORDED` is the one verdict whose meaning depends on the
 * caller, and reading it as one thing was a hole (review pass 2 of #114):
 *
 *   · a caller with NO record — `killProcessTree(child)` — is holding the
 *     process it spawned seconds ago. There is nothing to compare and nothing
 *     to prove; the handle is the identity, and refusing would mean no spawned
 *     child could be stopped;
 *   · a caller WITH a record that carries neither a creation tick nor an
 *     executable name — a `processes.json` written before #100 — handed over a
 *     bare number, and `confirmRecordedPid` has just said that number proves
 *     nothing. Killing it anyway walks straight around the refusal. No caller
 *     does this today, since `down` and `up` pre-confirm; it was a hole waiting
 *     for the next one.
 */
function vetoesRoot(code: string, fromRecord: boolean): boolean {
  if (ROOT_KILL_VETO.has(code)) return true;
  return fromRecord && code === 'IDENTITY_NOT_RECORDED';
}

/**
 * The members, judged again against a reading taken NOW.
 *
 * What each member is held to is the identity the first reading recorded for
 * it — its creation tick and its executable name — which is a real record, not
 * a bare number, so `confirmRecordedPid` can do its work unchanged.
 *
 * When the second reading cannot be taken at all, the members are swept as
 * before and the line says the identity was not re-confirmed. That is not the
 * root's case turned around: a reading DID happen, and it established that
 * these pids were descendants of a process we had proved ours. Refusing on the
 * failure of a second look would throw that fact away and leave the workers
 * this sweep exists to catch — the ones `/T` missed — running for good.
 *
 * The second look goes through the shutdown's held reading (`refresh`): when
 * it answers, the NEXT root of the same shutdown is judged on it too, which is
 * fresher than the one the shutdown started with (rule 2 of `ProcessReading`).
 */
async function reconfirmMembers(
  members: readonly LiveProcess[],
  rootPid: number,
  ownedPostgresPids: ReadonlySet<number>,
  reading: ProcessReading,
): Promise<LiveProcess[]> {
  // ONLY WHAT IS STILL ALIVE IS RE-READ FOR (#1046). The root kill usually
  // takes the whole tree with it — `/T` does by design, and every console
  // process Windows starts has at least a `conhost.exe` under it — and a member
  // that is dead has nothing left to confirm: it is not signalled, here or
  // below. Re-reading the table for it cost two timed-out PowerShell calls per
  // root on a machine whose table needs 11 s to answer, and could change
  // nothing.
  //
  // Asked WITHOUT the table (`isPidAlive`, signal 0), and that is safe against
  // pid reuse because the answer can only take a member OUT of consideration,
  // never let one through. "Dead" is the OS saying no process carries the
  // number now, so nothing can be killed under it. "Alive" says nothing about
  // WHO carries it — ours, or a stranger that took the freed number — and that
  // is exactly why an alive member still goes through the full re-read and the
  // identity check below, and is refused when the row is not the one the first
  // reading recorded.
  const alive = members.filter((m) => isPidAlive(m.pid));
  if (alive.length === 0) return [];
  if (!(await reading.refresh(SHUTDOWN_SNAPSHOT_BUDGET_MS))) {
    process.stderr.write(
      `KILL_UNCONFIRMED code=TABLE_UNREADABLE pid=${rootPid} the tree members are swept on the ` +
        `earlier reading: the table would not answer a second time\n`,
    );
    return alive;
  }
  const out: LiveProcess[] = [];
  for (const member of alive) {
    const verdict = confirmRecordedPid({
      // An empty name is a row WMI gave us without one; offering it as a
      // recorded name would read as "it changed" the moment the second reading
      // has one. One less proof, never a false refusal.
      recorded: {
        pid: member.pid,
        startedAt: member.startedAt,
        ...(member.name === '' ? {} : { name: member.name }),
      },
      live: asLive(reading.get(member.pid)),
      tableRead: true,
      ownedPostgresPids,
    });
    if (verdict.killable) {
      out.push(member);
      continue;
    }
    // Gone is not a refusal to report — the root kill above usually takes the
    // tree with it, which is exactly why this sweep is a backstop and not the
    // main path.
    if (verdict.code !== 'PID_GONE') process.stderr.write(`${formatRefusal(verdict)}\n`);
  }
  return out;
}

/**
 * What a caller holding a RECORD hands to `killPidTree`: the record, and the
 * reading it was confirmed on. The two travel together by type, so a recorded
 * pid can no longer reach the kill without the reading that identified it —
 * which is what let a second, shorter look throw that identification away
 * (#1046).
 */
export interface KillProof {
  recorded: RecordedProcess;
  reading: ProcessReading;
}

/**
 * What a caller holding a HANDLE knows of its process: whether it has exited,
 * and the identity a reading gave it when it started (`recordServiceTree`).
 *
 * While the process runs, the handle settles that the root is ours, and so is
 * the row the table shows for its number. Once it has exited, its number is
 * free and the row, if any, is somebody else's: the walk then starts from the
 * recorded date, and the root is not signalled (#844). The identity is never
 * judged like a record: a running handle whose identity is absent or bare
 * still kills its root.
 */
export interface HeldHandle {
  handle: RecordedProcess;
  exited: boolean;
}

export async function killPidTree(
  pid: number,
  ownedPostgresPids?: ReadonlySet<number>,
  proof?: KillProof | HeldHandle,
): Promise<void> {
  if (process.platform === 'win32') {
    // Snapshot the descendants BEFORE killing anything.
    //
    // `taskkill /T` walks the tree at the moment it runs, and that is not always
    // enough: `next dev` spawns Turbopack workers, and a worker whose parent has
    // already gone (or which re-parented) is no longer in the tree taskkill can
    // see. It survives, keeps :3000 held, and the next `up` reports it as an
    // orphan — reproduced live on 2026-08-21 by interrupting `up` during the
    // health wait (Codex, case CLI-03).
    //
    // Once the parent is dead the parent/child link is gone with it, so the list
    // has to be taken first. A caller with a record already holds that reading,
    // taken before it signalled anything (`ProcessReading`, rule 1), and it is
    // the one used: reading again here, with a shorter budget, is what refused
    // a pid the caller had just identified (#1046) — unless this shutdown has
    // signalled something since, and then one fresh look comes first (rule 4):
    // a held reading older than the earlier kills cannot tell a recorded root
    // from a stranger that took its number. Free when the caller already took
    // that look before judging the root itself. A live handle has no reading to
    // hand over and takes its own, at the short budget, because its kill does
    // not depend on it.
    const recordProof = proof !== undefined && 'recorded' in proof ? proof : undefined;
    if (recordProof) await recordProof.reading.lookBeforeJudgingRoot();
    const reading =
      recordProof?.reading ??
      ProcessReading.of(await processSnapshotWin(SHUTDOWN_SNAPSHOT_BUDGET_MS));
    const recorded = recordProof?.recorded;
    const rootRow = reading.get(pid);

    // WHERE THE WALK STARTS (#844): the process the caller identified, by its
    // creation date, and the one parentage rule says which rows are its
    // children whether it is still running, has exited, or left its number to
    // another process. A record is walked from the date it carries; a bare
    // record proves nothing and walks nothing (its root is refused below). A
    // RUNNING handle holds its number, so the row the reading shows for it is
    // its process: walked from that row's date (the recorded date only if the
    // reading misses the row). An EXITED handle holds nothing: the row is not
    // its process, and it is walked from the date its start recorded, never
    // from the row's. A handle with no date to walk from says so.
    const held = proof !== undefined && 'handle' in proof ? proof : undefined;
    const handleExited = held?.exited === true;
    const born = recorded
      ? recorded.startedAt
      : handleExited
        ? held?.handle.startedAt
        : (rootRow?.startedAt ?? held?.handle.startedAt);
    const descendants = born === undefined ? [] : reading.descendantsOf({ pid, startedAt: born });
    if (born === undefined && !recorded && reading.answered) {
      process.stderr.write(
        `KILL_UNCONFIRMED code=ROOT_UNDATED pid=${pid} no creation date is known for this ` +
          `process, which the table no longer shows as its own: none of its descendants is walked\n`,
      );
    }

    // WHAT IS IN THE TREE, before `/T` empties it without saying (issue #100).
    //
    // `taskkill /T` walks the tree at the moment it runs and force-kills every
    // member, and until now nobody asked what those members were. A service we
    // started can perfectly well have started a Postgres of its own against
    // ANOTHER data directory; `/T` would take it down with the rest, which is
    // the 2026-09-14 incident arrived at from a new direction. So: a postgres
    // in this tree that our data dir does not claim vetoes `/T` entirely, and
    // the rest of the tree is then killed one pid at a time, around it.
    const owned =
      ownedPostgresPids ?? (await ownedPostgresIfAnyInvolved([...descendants, rootRow ?? {}]));
    // WHO ASKED — a record, or a handle. The two are not the same claim, and
    // `vetoesRoot` is where the difference is spent. `{ pid }` stands in below
    // only so `confirmRecordedPid` has a row to read; it is never mistaken for
    // a record the caller actually produced.
    const fromRecord = recorded !== undefined;
    const { treeKillAllowed, root, foreign, killable } = confirmTree(
      {
        recorded: recorded ?? { pid },
        live: asLive(rootRow),
        tableRead: reading.answered,
        ownedPostgresPids: owned,
      },
      descendants.map(asLiveRecord),
      owned,
    );

    // A READING THAT NEVER HAPPENED CONFIRMS NOTHING (issue #114, review pass).
    //
    // `tableRead` false means the OS declined to answer — not "the tree is
    // empty". What follows from that depends on WHERE the pid came from, and
    // the distinction is the same one the `recorded` parameter draws:
    //
    //   · from a RECORD — a number written to processes.json minutes or days
    //     ago. Nothing confirms it, so nothing is signalled. The code used to
    //     fall through to `taskkill /F /PID <root>` here on the strength of
    //     that number alone, which is exactly the claim #100 retired.
    //   · from a live HANDLE — `killProcessTree(child)`, a process we spawned
    //     seconds ago and are still holding. There is nothing to confirm: the
    //     handle is the identity. Refusing here would mean a Windows machine
    //     whose WMI is slow or blocked could no longer stop its own children —
    //     which is not a hypothesis. The GitHub Windows runner does exactly
    //     that, and the first shape of this fix left `detach.test.ts`'s
    //     grandchild alive there. The old reach stands, and the line says the
    //     identity was not confirmed rather than implying it was.
    if (!root.killable && root.code === 'TABLE_UNREADABLE') {
      if (fromRecord) {
        process.stderr.write(`${formatRefusal(root)}\n`);
        return;
      }
      process.stderr.write(
        `KILL_UNCONFIRMED code=TABLE_UNREADABLE pid=${pid} is a live handle, not a record: ` +
          `the tree kill proceeds with the identity unconfirmed\n`,
      );
    }

    // The root was read and the reading does not vouch for it: the number has
    // been recycled onto another process, onto a Postgres we cannot claim, or
    // it was written down as a bare number that proves nothing. The members
    // are the root's own by the parentage rule they were walked by (#844), and
    // are still swept below: only the root is spared.
    const rootVetoed = !root.killable && vetoesRoot(root.code, fromRecord);
    if (rootVetoed) process.stderr.write(`${formatRefusal(root)}\n`);
    // The handle's process has exited: its number is free, and whoever the
    // table shows on it is not ours. Never signalled; said when somebody holds
    // the number now.
    if (handleExited && rootRow) {
      process.stderr.write(
        `KILL_REFUSED code=PID_RECYCLED pid=${pid} the process this handle held has exited and ` +
          `its number now names ${rootRow.name ?? 'another process'}: only the children it left are swept\n`,
      );
    }
    // Nothing to signal: the pid is not in the table at all, or its process is
    // known to have exited.
    const rootGone = (!root.killable && root.code === 'PID_GONE') || handleExited;

    for (const stranger of foreign) {
      process.stderr.write(
        `KILL_REFUSED code=FOREIGN_POSTGRES pid=${stranger.pid} is a ${stranger.name} in the tree ` +
          `of pid ${pid} that our data dir does not claim; the tree kill was done pid by pid around it\n`,
      );
    }

    // What this call signals — or finds already dead — struck from the held
    // reading at the end (rule 3 of `ProcessReading`): the next root of the
    // same shutdown is judged on that reading, and it must not vouch for a
    // number that is free to be handed to somebody else.
    const spent: number[] = [];
    if (treeKillAllowed && !handleExited) {
      spent.push(pid, ...descendants.map((d) => d.pid));
      try {
        // /T = kill children too. /F = force. We don't care if it failed (the
        // process may already be gone); the next call site already handles
        // unreachable services.
        await execa('taskkill', ['/T', '/F', '/PID', String(pid)], { reject: false });
      } catch {
        /* best-effort */
      }
    } else if (!rootVetoed && !rootGone) {
      spent.push(pid);
      // No `/T`: the root alone, then the members we vouched for below.
      try {
        await execa('taskkill', ['/F', '/PID', String(pid)], { reject: false });
      } catch {
        /* best-effort */
      }
    }

    // Then sweep whatever the tree walk missed. Each of these was created while
    // OUR process held its number (the parentage rule, #844), so killing it is
    // never someone else's work, except for the postgres exclusion above, which
    // is why this iterates the vouched-for list and not the raw descendants.
    //
    // THE WINDOW. Between the reading above and the kills below sits the root
    // kill, which takes as long as `taskkill` takes; and Windows hands a freed
    // number to the next process that asks. So a member confirmed a moment ago
    // can be a stranger by the time its turn comes — the same hazard the root
    // is already held to, and it was documented for the root only (review pass
    // 3 of #114). Each member is now re-confirmed against a FRESH reading,
    // against the identity the FIRST reading recorded for it: same rule, same
    // codes, same refusals.
    //
    // Two windows this does NOT close, said rather than implied:
    //
    //   · `taskkill /T` walks the tree itself, inside taskkill, and kills what
    //     it finds. A child spawned after our reading and before that walk is
    //     killed without ever having been seen here. It IS a descendant of a
    //     process we proved ours, which is the whole licence `/T` runs on;
    //     what is lost is the ability to say afterwards what was in there.
    //   · the same gap remains between this second reading and each taskkill
    //     below. It is smaller — no root kill sits in it — but it is not zero,
    //     and no reading can close it. A pid is not a handle; on Windows this
    //     is the floor.
    const vouched =
      killable.length > 0 ? await reconfirmMembers(killable, pid, owned, reading) : [];
    // Every member judged here is struck, killed or not: a dead one's number is
    // free, and striking can only ever take a row away from the reading.
    spent.push(...killable.map((m) => m.pid));
    for (const child of vouched) {
      if (!isPidAlive(child.pid)) continue;
      try {
        await execa('taskkill', ['/F', '/PID', String(child.pid)], { reject: false });
      } catch {
        /* best-effort */
      }
    }
    reading.forget(spent);
    return;
  }

  // A detached child leads its own process group (see spawnRunner/spawnWeb), so
  // signalling -pid reaches every descendant. A non-detached child has no such
  // group; the negative signal then throws ESRCH and we fall back to the pid.
  const signalTree = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        /* already dead */
      }
    }
  };

  signalTree('SIGTERM');
  // Give it ~1.5s to flush, then escalate.
  await new Promise((r) => setTimeout(r, 1500));
  if (isPidAlive(pid)) signalTree('SIGKILL');
}

/**
 * Probe whether a PID is currently alive: not established as gone, by the
 * shared reading (`processState`, @nodal-agents/shared/process-state). A zombie
 * (exited, not reaped) is gone; EPERM (exists, another account's) is alive; a
 * reading that establishes nothing is alive too. It used to read as gone, so a
 * wait could report dead a process it had not seen end.
 */
export function isPidAlive(pid: number): boolean {
  return processNotGone(pid);
}

/**
 * Poll until a PID is no longer alive, or the timeout elapses. Returns true
 * if the process died within the window, false if it's still alive at the
 * deadline. Used after a kill to confirm a process (and, for Postgres, its
 * Win32 shared-memory segment) is really gone before we proceed.
 */
export async function waitForPidDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(250);
  }
  return !isPidAlive(pid);
}

/**
 * The CLI runs in two layouts:
 *
 *   1. **Bundled pack** (npm install -g): all artifacts are siblings under
 *      a single dir. `cli.js` + `runner.js` + `web/` + `migrations/` live
 *      next to each other. `BUNDLED_ROOT` resolves to that dir.
 *
 *   2. **Monorepo dev** (tsx): this file lives at `apps/cli/src/lib/processes.ts`
 *      (or `apps/cli/dist/index.js` after a local tsup build). Walk up to
 *      find `pnpm-workspace.yaml` and the apps live as siblings under it.
 *
 * `BUNDLED_ROOT` is the truthy signal — when `<here>/runner.js` exists, we're
 * in the bundled pack and use sibling paths. Otherwise we fall back to the
 * monorepo walk.
 */
const BUNDLED_ROOT: string | null = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  return existsSync(join(here, 'runner.js')) ? here : null;
})();

function resolveAppDir(appName: string): string {
  const here = fileURLToPath(import.meta.url);
  const fileDir = dirname(here);

  // Walk up until we hit a dir that contains both `apps/` and a top-level package.json
  // (the monorepo root). Cap the walk to avoid infinite loops.
  let cursor = fileDir;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return join(cursor, appName);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // Fallback: assume dev layout (4 dirs up from src/lib)
  return resolve(fileDir, '..', '..', '..', '..', appName);
}

/**
 * How a spawned service is wired to its log file and to the CLI's lifetime.
 *
 * ATTACHED (the default, `nodal-agents up`): the child's stdout/stderr are
 * pipes, forwarded into ~/.nodalai/logs/<svc>.log by the CLI itself. The CLI
 * stays in the foreground and tears the children down on Ctrl+C.
 *
 * DETACHED (`up --detach`): the child must OUTLIVE the CLI. It is started by
 * `startOutliving` (outliving.ts), which writes the log through a descriptor
 * the child owns and gives it no console window on Windows.
 */
export interface SpawnServiceOptions {
  /** Survive the CLI process — see the interface doc for what that changes. */
  detach?: boolean;
}

/** The stdio of an attached service: pipes, forwarded to its log by the CLI. */
const ATTACHED_STDIO: Partial<Options> = { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' };

/**
 * A service's log, opened for one start: rotated when too large, then this
 * start's header appended, synchronously, BEFORE the service starts. Returns
 * the open descriptor.
 *
 * While a service started by `up --detach` runs on Windows, its log is held
 * by the `cmd.exe` that redirects its output (`startOutliving`), which lets
 * others read it but not write it: that cmd is the one writer of the log for
 * the service's life. Every write Nodal makes itself (rotation, header) is
 * therefore made before the service starts, and synchronously: an
 * asynchronous open would race the redirection and fail after the service
 * had started. A log that cannot be opened stops the start here, with its
 * reason.
 */
export function openServiceLog(logFile: string, header: string): number {
  rotateLogIfNeeded(logFile);
  let fd: number;
  try {
    fd = openSync(logFile, 'a');
  } catch (err) {
    throw new Error(
      `SERVICE_LOG_UNAVAILABLE: ${logFile} cannot be opened for appending: ` +
        `${err instanceof Error ? err.message : String(err)}. Another program still writes ` +
        'it (on Windows, a service of an earlier start that is still running).',
      { cause: err },
    );
  }
  try {
    writeSync(fd, header);
  } catch (err) {
    closeSync(fd);
    throw new Error(
      `SERVICE_LOG_UNAVAILABLE: ${logFile} cannot be written: ` +
        `${err instanceof Error ? err.message : String(err)}.`,
      { cause: err },
    );
  }
  return fd;
}

/**
 * The stream a foreground start pipes its service's output into, on the
 * descriptor `openServiceLog` opened. A write that fails later is said on
 * standard error, never left to crash `up`.
 */
export function serviceLogStream(logFile: string, fd: number): WriteStream {
  const stream = createWriteStream(logFile, { fd });
  stream.on('error', (err) => {
    process.stderr.write(`SERVICE_LOG_WRITE_FAILED ${logFile}: ${err.message}\n`);
  });
  return stream;
}

/**
 * Spawn the runner as a child process.
 *
 * - Bundled mode: `node <pack>/runner.js` (single-file esbuild bundle).
 * - Dev mode: `tsx apps/runner/src/server.ts` from the monorepo. tsx is in
 *   apps/runner's devDeps. On Windows we resolve the .CMD wrapper
 *   explicitly because Node's spawn doesn't auto-add the .CMD extension.
 */
export function spawnRunner(env: ChildEnv, opts: SpawnServiceOptions = {}): ResultPromise {
  const logFile = join(LOG_DIR, 'runner.log');

  let bin: string;
  let args: string[];
  let cwd: string;

  if (BUNDLED_ROOT) {
    bin = process.execPath; // current node binary
    args = [join(BUNDLED_ROOT, 'runner.js')];
    cwd = BUNDLED_ROOT;
  } else {
    const runnerDir = resolveAppDir('apps/runner');
    bin = resolveLocalBin(runnerDir, 'tsx');
    args = ['src/server.ts'];
    cwd = runnerDir;
  }

  const log = openServiceLog(
    logFile,
    `\n--- spawnRunner ${new Date().toISOString()} ---\n` +
      `mode: ${BUNDLED_ROOT ? 'bundled' : 'dev'}\n` +
      `cwd: ${cwd}\n` +
      `bin: ${bin}\n` +
      `env keys: ${Object.keys(env).join(',')}\n\n`,
  );

  // The child's WHOLE environment, removals applied (#454): with execa's
  // default `extendEnv`, the launcher's variables would be merged back
  // underneath and a removed key would reappear.
  const childEnv = childProcessEnv(process.env, env);
  if (opts.detach) {
    closeSync(log);
    return startOutliving({ file: bin, args, cwd, env: childEnv, logFile });
  }
  const outStream = serviceLogStream(logFile, log);
  const child = execa(bin, args, {
    cwd,
    env: childEnv,
    extendEnv: false,
    ...ATTACHED_STDIO,
    windowsHide: true,
    reject: false,
    // Only need a shell wrapper to invoke the .CMD tsx launcher on Windows.
    // process.execPath is the literal node binary, no shell needed.
    shell: !BUNDLED_ROOT && process.platform === 'win32',
  });
  child.stdout?.pipe(outStream);
  child.stderr?.pipe(outStream);
  return child;
}

export interface SpawnWebOptions extends SpawnServiceOptions {
  /**
   * When true, spawn `next dev` (HMR enabled, no build required).
   * When false (default), spawn `next start` against a prebuilt `.next/` dir.
   *
   * Dev mode is the right choice for active migration work: edits to web
   * source reload in the browser without rebuilding. Start mode is a couple
   * hundred ms faster on response and matches what we'd ship.
   */
  dev?: boolean;
}

/**
 * Spawn the web (Next.js) as a child process.
 *
 * - Bundled mode: `node <pack>/web/server.js` — the Next standalone server.
 *   `--dev` is ignored because the standalone build is prod-only (no HMR
 *   available without the source tree).
 * - Dev mode: `next dev` or `next start` from apps/web/.
 */
export function spawnWeb(env: ChildEnv, opts: SpawnWebOptions = {}): ResultPromise {
  const logFile = join(LOG_DIR, 'web.log');

  let bin: string;
  let args: string[];
  let cwd: string;
  let modeLabel: string;

  if (BUNDLED_ROOT) {
    bin = process.execPath;
    args = [join(BUNDLED_ROOT, 'web', 'server.js')];
    cwd = join(BUNDLED_ROOT, 'web');
    modeLabel = 'bundled-standalone';
  } else {
    const webDir = resolveAppDir('apps/web');
    bin = resolveLocalBin(webDir, 'next');
    // `next dev` runs Turbopack (Next 16 default). It handles workspace
    // .js → .ts resolution natively for transpiled packages, so the webpack()
    // hook in next.config.ts (used only by `next build --webpack`) is a no-op
    // in dev mode. Forcing --webpack in dev triggers a regression in Next 16
    // where next-flight-css-loader no longer chains PostCSS, which breaks
    // tailwind imports. Keeping Turbopack for dev and webpack for prod build
    // is the canonical Next 16 setup.
    const subcommand = opts.dev ? 'dev' : 'start';
    // The address to listen on, given the way these two take it. `next dev`
    // and `next start` ignore HOSTNAME (only the standalone server above reads
    // it) and otherwise listen on every address of both families, whatever
    // `bind` says. With -H they listen where the published package does, and
    // the dashboard holds the other loopback address of its port itself
    // (apps/web/src/instrumentation.ts), from the same HOSTNAME.
    const hostname = env['HOSTNAME'];
    if (hostname === undefined || hostname === '') {
      throw new Error('spawnWeb: HOSTNAME is not set; the dashboard would listen everywhere.');
    }
    args = [subcommand, '-H', hostname];
    cwd = webDir;
    modeLabel = subcommand;
  }

  const log = openServiceLog(
    logFile,
    `\n--- spawnWeb ${new Date().toISOString()} ---\n` +
      `cwd: ${cwd}\n` +
      `bin: ${bin}\n` +
      `mode: ${modeLabel}\n` +
      `env keys: ${Object.keys(env).join(',')}\n\n`,
  );

  // The child's WHOLE environment, removals applied (#454), as for the runner.
  const childEnv = childProcessEnv(process.env, env);
  if (opts.detach) {
    closeSync(log);
    return startOutliving({ file: bin, args, cwd, env: childEnv, logFile });
  }
  const outStream = serviceLogStream(logFile, log);
  const child = execa(bin, args, {
    cwd,
    env: childEnv,
    extendEnv: false,
    ...ATTACHED_STDIO,
    windowsHide: true,
    reject: false,
    shell: !BUNDLED_ROOT && process.platform === 'win32',
  });
  child.stdout?.pipe(outStream);
  child.stderr?.pipe(outStream);
  return child;
}

/** What a server's exit code says when it is one of the loopback twin's (packages/shared). */
const TWIN_EXIT_MEANING: Record<LoopbackTwinExitReason, string> = {
  LOOPBACK_TWIN_IN_USE: 'another program listens on the other loopback address of its port',
  LOOPBACK_TWIN_UNAVAILABLE: 'the other loopback address of its port cannot be listened on',
  LOOPBACK_TWIN_LOST: 'it lost the other loopback address of its port',
};

/** A service exited while `up` was still waiting for it to be healthy. */
export class ServiceExitedError extends Error {
  /** The loopback twin's reason, when the exit code is one of its codes. */
  readonly twinReason: LoopbackTwinExitReason | null;
  constructor(
    readonly service: 'runner' | 'web',
    readonly exitCode: number | null,
    /** The signal that ended it, as Node names it; a process ended so has no exit code. */
    readonly signal: string | null = null,
  ) {
    const twinReason = loopbackTwinExitReason(exitCode);
    super(
      signal !== null
        ? `${service} exited during the start (ended by ${signal}, no exit code)`
        : twinReason === null
          ? `${service} exited during the start (exit code ${exitCode ?? 'none'})`
          : `${service} exited during the start: ${TWIN_EXIT_MEANING[twinReason]} (${twinReason}, exit code ${exitCode})`,
    );
    this.name = 'ServiceExitedError';
    this.twinReason = twinReason;
  }
}

/**
 * Rejects as soon as `child` exits, while the start is not over. `startOver()`
 * ends the watch: an exit after that is the running stack's business (the
 * foreground `up` races on it), not a failed start, and nothing rejects.
 */
export function exitedDuringStart(
  child: PromiseLike<{ exitCode?: number | null; signal?: string | undefined }>,
  service: 'runner' | 'web',
): { promise: Promise<never>; startOver: () => void } {
  let starting = true;
  const promise = new Promise<never>((_resolve, reject) => {
    child.then(
      (r) => {
        if (starting) reject(new ServiceExitedError(service, r.exitCode ?? null, r.signal ?? null));
      },
      () => {
        if (starting) reject(new ServiceExitedError(service, null));
      },
    );
  });
  return {
    promise,
    startOver: () => {
      starting = false;
    },
  };
}

/** How long `up --detach` looks for the services cmd.exe started, all readings included. */
export const OUTLIVING_PID_BUDGET_MS = 30_000;

/** One service started by `startOutliving`, as `up` holds it. */
export interface OutlivingLaunch {
  service: 'runner' | 'web';
  child: ProcessEnd & { readonly pid?: number | undefined };
}

export interface OutlivingPidDeps {
  platform: NodeJS.Platform;
  /** One reading of the whole process table, bounded by `timeoutMs`. */
  read: (timeoutMs: number) => Promise<Map<number, ProcessRecord>>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const CONSOLE_HOST_NAMES = new Set(['conhost.exe', 'openconsole.exe']);

/**
 * The pid of each service `startOutliving` started, the one `up` records and
 * `down` stops.
 *
 * Off Windows it is the pid of the process started. On Windows that process is
 * cmd.exe, which ends with the launcher: the service is the one process cmd
 * CREATED that is not its console host, by the product's one parentage rule
 * (`descendantsOf`, @nodal-agents/shared/process-tree, #844). A parent pid
 * alone would also name a process an earlier holder of cmd's number created,
 * and record a stranger as the service, which `down` would then stop. A
 * reading is used only when cmd is still running AFTER it (`hasExited` asked
 * again once the table is in): its handle was open throughout, so the row
 * under its number is cmd itself. Each reading of the process table looks for ALL the
 * services at once, and readings are repeated, a short pause apart, until each
 * has been found or `budgetMs` is spent (cmd may not have started its child
 * yet at the first one).
 *
 * Throws, and never returns cmd's own pid in place of a service's: a
 * `ServiceExitedError` when cmd has ended (the service ended with it), and
 * `OUTLIVING_SERVICE_NOT_FOUND` when the budget is spent or cmd has more than
 * one such child. The caller stops what it started.
 */
export async function outlivingServicePids(
  launches: readonly OutlivingLaunch[],
  deps: OutlivingPidDeps = {
    platform: process.platform,
    read: (timeoutMs) => processSnapshotWin(timeoutMs),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  },
  budgetMs: number = OUTLIVING_PID_BUDGET_MS,
): Promise<Map<'runner' | 'web', number>> {
  const found = new Map<'runner' | 'web', number>();
  const started: Array<OutlivingLaunch & { cmd: number }> = [];
  for (const launch of launches) {
    const cmd = launch.child.pid;
    if (cmd === undefined) {
      throw new Error(
        `OUTLIVING_SERVICE_NOT_FOUND: the ${launch.service} was not started (no pid).`,
      );
    }
    started.push({ ...launch, cmd });
    if (deps.platform !== 'win32') found.set(launch.service, cmd);
  }
  if (deps.platform !== 'win32') return found;

  // A cmd.exe that has ended is its service ending. Asked before each reading
  // AND after it, before the table is read: a cmd that ends while the table is
  // being read gives its number back, and the table may show another process
  // under it, whose child would be recorded as the service.
  const throwIfExited = (): void => {
    for (const { service, child } of started) {
      if (hasExited(child)) throw new ServiceExitedError(service, child.exitCode, child.signalCode);
    }
  };
  const deadline = deps.now() + budgetMs;
  let last = 'no reading was made';
  for (;;) {
    throwIfExited();
    const remaining = deadline - deps.now();
    if (remaining <= 0) break;
    const table = await deps.read(remaining);
    throwIfExited();
    const missing: string[] = [];
    for (const { service, cmd } of started) {
      if (found.has(service)) continue;
      const children = descendantsOf(table, cmd).filter(
        (r) => r.ppid === cmd && !CONSOLE_HOST_NAMES.has((r.name ?? '').toLowerCase()),
      );
      if (children.length > 1) {
        throw new Error(
          `OUTLIVING_SERVICE_NOT_FOUND: cmd.exe (pid ${cmd}) that started the ${service} has ` +
            `${children.length} children (${children.map((c) => `${c.name ?? '?'} ${c.pid}`).join(', ')}); ` +
            'none is recorded in its place.',
        );
      }
      if (children.length === 1) found.set(service, children[0]!.pid);
      else missing.push(`${service} (cmd.exe pid ${cmd})`);
    }
    if (missing.length === 0) return found;
    last =
      table.size === 0
        ? `the process table could not be read (${lastSnapshotFailure ?? 'no reason given'})`
        : `not yet started by: ${missing.join(', ')}`;
    if (deadline - deps.now() <= 0) break;
    await deps.sleep(Math.min(250, Math.max(0, deadline - deps.now())));
  }
  throw new Error(
    `OUTLIVING_SERVICE_NOT_FOUND: the services were not found under the cmd.exe that started ` +
      `them within ${budgetMs} ms; last reading: ${last}.`,
  );
}

/**
 * Resolve the path to a local node_modules/.bin entry, picking the .CMD
 * wrapper on Windows so Node's spawn can find and execute it directly.
 */
function resolveLocalBin(packageDir: string, binName: string): string {
  const ext = process.platform === 'win32' ? '.CMD' : '';
  return join(packageDir, 'node_modules', '.bin', `${binName}${ext}`);
}

// ─── PID file helpers ─────────────────────────────────────────────────────────

export interface PidFile {
  runner?: number;
  web?: number;
  /**
   * Every process our services spawned underneath themselves, captured while
   * the tree was still intact. See `recordServiceTree`.
   */
  children?: ProcessRecord[];
  /**
   * The runner and web pids as the process table saw them at startup — creation
   * tick and executable name, not just the number. See `recordServiceTree`.
   */
  roots?: ProcessRecord[];
}

/**
 * Record the full descendant tree of the running services, for a shutdown that
 * happens later.
 *
 * ## Why this cannot be done at shutdown time
 *
 * `killPidTree` snapshots descendants just before killing, which works when we
 * are the ones initiating the stop. It does NOT work for Ctrl+C, and that is
 * the case that kept stranding a Next server:
 *
 * Ctrl+C is delivered by Windows to every process in the console group at once,
 * not to us first. So by the time our SIGINT handler runs and asks WMI for the
 * tree, the intermediate links are already dying. In dev the chain is
 * cmd.exe → `next dev` → start-server.js; the middle process exits, and a walk
 * from the cmd.exe pid then finds nothing, because a dead parent leaves no
 * parent/child edge behind. The grandchild survives holding :3000, and the next
 * `up` reports it as an orphan.
 *
 * Reproduced by an external validator on 2026-08-21 (case 3a): the survivor was
 * `next/dist/server/lib/start-server.js` pid 57924, whose recorded parent 26256
 * was neither of the pids we had announced — proof there had been a middle link
 * and that it was already gone.
 *
 * So the tree is captured right after the services report healthy, while every
 * link still exists, and persisted next to the pids. Shutdown then sweeps a list
 * it already holds instead of trying to rebuild one from a collapsing tree.
 *
 * Cost sits at startup, off the shutdown path — which also removes the seconds
 * a cold WMI call was adding to every stop.
 *
 * ## The ONE writer of the pid record (#767)
 *
 * Every service we start is recorded HERE, with its identity, and this is the
 * only function that writes `processes.json` for a start (`writePids` is not
 * exported). `up` calls it twice: right after the services are spawned — so a
 * `down` issued at ANY point after the spawn finds identities, instead of
 * racing the health wait — and again once they are healthy, when the tree is
 * complete. Until 0.9.7 the first write was a bare `writePids`, and the
 * identities only arrived after the health check, a PowerShell enumeration
 * later: a `down` run the moment the web answered (the pack smoke does exactly
 * that) read bare numbers and refused to stop its own stack.
 */
export async function recordServiceTree(pids: PidFile): Promise<RecordOutcome> {
  const services = [
    { label: 'runner', pid: pids.runner },
    { label: 'web', pid: pids.web },
  ].filter((s): s is { label: string; pid: number } => typeof s.pid === 'number' && s.pid > 0);

  // No process table exists off Windows: the pids are written as they are, and
  // `down` / `up` say so out loud when they act on them (see
  // `unconfirmedIdentityNotice`). This is a fact about the platform, not a
  // failure to record — hence `tableAvailable`, so the caller does not warn.
  if (process.platform !== 'win32') {
    writePids(pids);
    return { identified: [], unidentified: [], tableAvailable: false };
  }

  const snapshot = await processSnapshotWin();

  // MERGE with what the same start already recorded, never replace it. The
  // refresh after the health check runs on the record the spawn-time call wrote,
  // and a reading that is empty (the OS did not answer — the reason was printed
  // by `readProcessTableWin`) or PARTIAL (one root missing from the table) must
  // not turn an identity already on disk back into a bare number: that is the
  // very defect this function exists to prevent. A new reading replaces an
  // identity only with one for the SAME pid; a pid it does not list keeps the
  // identity it had. The record is "the same start" when both service pids are
  // unchanged — a pid file left by another run lends nothing.
  const prior = readPids();
  const sameStart = prior?.runner === pids.runner && prior?.web === pids.web;
  const priorRoots = sameStart ? (prior?.roots ?? []) : [];

  const children: ProcessRecord[] = [];
  const roots: ProcessRecord[] = [];
  const unidentified: number[] = [];
  const seen = new Set<number>();
  for (const { pid: root } of services) {
    // The ROOTS are recorded too, and that is the whole of #100 for the two
    // services. `runner` and `web` were stored as bare NUMBERS, so a later
    // `down` or `up` had nothing whatsoever to check them against: no creation
    // tick, no executable name. A number alone is not an identity, and the next
    // boot was killing on it.
    const rec = snapshot.get(root) ?? priorRoots.find((r) => r.pid === root);
    if (rec) roots.push(rec);
    else unidentified.push(root);
    // Walked from the identity just established, by the one parentage rule
    // (#844): a process older than the service that names its number is not
    // written down as one of its children. No identity, no date, no walk.
    for (const child of rec ? descendantsOf(snapshot, rec) : []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      children.push(child);
    }
  }
  // Children recorded earlier stay (the sweep checks their tick before it kills
  // anything), so a partial reading does not shorten the list.
  if (sameStart) {
    for (const child of prior?.children ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      children.push(child);
    }
  }
  writePids({ ...pids, children, roots });
  return { identified: roots.map((r) => r.pid), unidentified, tableAvailable: true };
}

/**
 * What `recordServiceTree` managed to identify. `unidentified` is a list the
 * caller must SAY, not drop: a pid written without its identity is one `down`
 * will refuse to stop (invariant #4: the refusal is deferred, the cause is not).
 */
export interface RecordOutcome {
  identified: number[];
  unidentified: number[];
  /** False off Windows, where there is no process table to identify anything with. */
  tableAvailable: boolean;
}

/**
 * What we recorded about a root service pid, or a bare record when the pid file
 * predates #100 (or was written before `recordServiceTree` got to run).
 *
 * A bare record is REFUSED by `confirmRecordedPid`, not waved through: that is
 * the point. `up` then reports the pid it declined to kill instead of killing
 * a number it cannot identify.
 */
export function recordedRoot(pids: PidFile | null, pid: number): RecordedProcess {
  const found = pids?.roots?.find((r) => r.pid === pid);
  if (!found) return { pid };
  return { pid, startedAt: found.startedAt, ...(found.name ? { name: found.name } : {}) };
}

/**
 * The children a pid file records, split by the one parentage rule (#844):
 * those a walk from a recorded root reaches inside the record itself, and the
 * others.
 *
 * Every child was written down by a walk of a single reading, so the record is
 * closed under parentage: each child carries the pid of its parent
 * (`ProcessRecord.ppid`), and that parent is a recorded root or another
 * recorded child. A child the walk does not reach was adopted by a version
 * that walked by number alone (the csrss case), or hangs from a root the file
 * does not identify: a file written before #100 has no `roots`, and none of
 * its children is reached.
 */
export function recordedDescendants(record: PidFile | null): {
  reached: ProcessRecord[];
  unreached: ProcessRecord[];
} {
  const roots = record?.roots ?? [];
  const children = record?.children ?? [];
  const table = new Map<number, ProcessRecord>();
  for (const rec of [...roots, ...children]) table.set(rec.pid, rec);
  const reachedPids = new Set<number>();
  for (const root of roots) {
    for (const rec of descendantsOf(table, root)) reachedPids.add(rec.pid);
  }
  return {
    reached: children.filter((c) => reachedPids.has(c.pid)),
    unreached: children.filter((c) => !reachedPids.has(c.pid)),
  };
}

/**
 * The pids `up` may call its own in `table`: the services the pid file
 * records, the children it records that descend from them, and every
 * descendant of a recorded identity in the table.
 *
 * Each recorded identity is walked from its creation date by the one
 * parentage rule (`@nodal-agents/shared/process-tree`, #844), whether it is
 * still running, has exited, or left its number to another process. A pid
 * recorded as a bare number has no date and nothing is walked from it. Before
 * this, a process created by an earlier holder of a recorded number, older
 * than ours, was adopted, and a port it held read as our orphan instead of a
 * stranger's port.
 *
 * Owning is not killing: every pid here still meets `confirmRecordedPid` on a
 * fresh reading before it is signalled.
 */
export function pidsOwnedByRecord(
  known: PidFile | null,
  table: ReadonlyMap<number, ProcessRecord>,
): Set<number> {
  const children = recordedDescendants(known).reached;
  const owned = new Set<number>(
    [known?.runner, known?.web].filter((p): p is number => typeof p === 'number' && p > 0),
  );
  for (const child of children) owned.add(child.pid);
  for (const identity of [...(known?.roots ?? []), ...children]) {
    for (const rec of descendantsOf(table, identity)) owned.add(rec.pid);
  }
  return owned;
}

/**
 * Kill anything `recordServiceTree` saw that is still alive.
 *
 * Identity is checked before killing: a recorded pid is only killed when the
 * process now carrying that number was created at the same tick. Windows
 * recycles pids, and a list minutes old would otherwise be a licence to kill an
 * unrelated process — the same mistake the ownership guard in `up` exists to
 * prevent, arrived at from the other direction.
 *
 * Returns the pids actually killed, so the caller can say what it did.
 */
export async function sweepRecordedChildren(
  record: PidFile | null,
  ownedPostgresPids?: ReadonlySet<number>,
): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  // Only a child the record shows descending from a recorded root (#844). The
  // others are refused, one line each, before any table is read: their claim
  // to be ours is the record's, and the record does not support it.
  const { reached, unreached } = recordedDescendants(record);
  for (const stranger of unreached.filter((c) => isPidAlive(c.pid))) {
    process.stderr.write(
      `KILL_REFUSED code=NOT_A_DESCENDANT pid=${stranger.pid} is recorded as a child, but no ` +
        `recorded root reaches it by the parentage rule; it is not stopped\n`,
    );
  }
  const alive = reached.filter((c) => isPidAlive(c.pid));
  if (alive.length === 0) return [];

  const snapshot = await processSnapshotWin();
  // An unreadable table used to mean "kill nothing", by accident: every lookup
  // missed and every record was skipped in silence. It now means that on
  // purpose, and says so — `confirmRecordedPid` refuses with TABLE_UNREADABLE
  // rather than letting a guard switch itself off without a word (#100).
  const tableRead = snapshot.size > 0;
  const owned =
    ownedPostgresPids ??
    (await ownedPostgresIfAnyInvolved(alive.flatMap((rec) => [rec, snapshot.get(rec.pid) ?? {}])));
  const killed: number[] = [];
  for (const rec of alive) {
    const verdict = confirmRecordedPid({
      recorded: rec,
      live: asLive(snapshot.get(rec.pid)),
      tableRead,
      ownedPostgresPids: owned,
    });
    if (!verdict.killable) {
      // PID_GONE is not a refusal, it is a process that died between the two
      // probes — reporting it would turn an ordinary race into a warning.
      if (verdict.code !== 'PID_GONE') process.stderr.write(`${formatRefusal(verdict)}\n`);
      continue;
    }
    try {
      await execa('taskkill', ['/F', '/PID', String(rec.pid)], { reject: false });
      killed.push(rec.pid);
    } catch {
      /* best-effort */
    }
  }
  return killed;
}

function writePids(pids: PidFile): void {
  writeFileSync(join(PID_DIR, 'processes.json'), JSON.stringify(pids, null, 2), 'utf-8');
}

export function readPids(): PidFile | null {
  const pidFile = join(PID_DIR, 'processes.json');
  if (!existsSync(pidFile)) return null;
  try {
    return JSON.parse(readFileSync(pidFile, 'utf-8')) as PidFile;
  } catch {
    return null;
  }
}

/**
 * Forget every pid except those in `keep`, which `down` could not stop.
 *
 * `clearPids` after a REFUSED stop erased the only handle on a stack that was
 * still running: the next `down` answered "No running Nodal-Agents processes
 * found" over a runner still holding :3001 (#767). A pid that is still alive
 * and was not stopped stays on record, with its identity if it had one, so the
 * next `down` says the same true thing again until the pid is gone.
 */
export function retainPids(pids: PidFile, keep: ReadonlySet<number>): void {
  const runner = pids.runner !== undefined && keep.has(pids.runner) ? pids.runner : undefined;
  const web = pids.web !== undefined && keep.has(pids.web) ? pids.web : undefined;
  writePids({
    ...(runner !== undefined ? { runner } : {}),
    ...(web !== undefined ? { web } : {}),
    // Every root stays, kept or not: the children recorded under a root are
    // reached from it, and only from it (#844). A root no longer named as
    // `runner` or `web` is an identity, never a pid to stop.
    roots: pids.roots ?? [],
    children: pids.children ?? [],
  });
}

export function clearPids(): void {
  const pidFile = join(PID_DIR, 'processes.json');
  if (existsSync(pidFile)) {
    writeFileSync(pidFile, JSON.stringify({}), 'utf-8');
  }
}

// ─── Health check ─────────────────────────────────────────────────────────────

/**
 * Wait until a service's /api/health endpoint returns 200.
 * Polls every 500ms, times out after timeoutMs.
 *
 * Asked with the install's proof (`workerSecret`): both servers admit no
 * caller without it, in every auth mode (packages/auth request-origin.ts).
 */
export async function waitForHealth(
  url: string,
  timeoutMs = 30_000,
  workerSecret: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`${url}/api/health`, {
        headers: installProof(workerSecret),
        signal: controller.signal,
      });
      clearTimeout(t);
      if (res.status === 200) return;
    } catch {
      // Not ready yet
    }
    await sleep(500);
  }
  throw new Error(`Service at ${url} did not become healthy within ${timeoutMs}ms`);
}

/**
 * Prove the web app actually RENDERS, not just that it answers /api/health.
 * That endpoint is a trivial route: it stays 200 even when every (dashboard)
 * page 500s — e.g. when a runtime dependency of the standalone build is
 * missing from the pack's package.json (caught live on the 0.7.8 ritual:
 * discord.js absent → MODULE_NOT_FOUND on every dashboard route, CLI still
 * printed "All services healthy"). GET / follows redirects (login/onboarding
 * are fine landings); anything 5xx after the deadline is a hard failure.
 */
export async function assertWebRenders(
  url: string,
  timeoutMs = 300_000,
  workerSecret: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      // Per-attempt budget must survive `next dev`'s cold Turbopack compile of
      // the dashboard: the FIRST GET / hangs (no response at all) until the
      // compile finishes — sometimes minutes on a cold cache. A short abort
      // made every attempt "unreachable" and tore the dev stack down at boot
      // (live incident, 2026-07-12, right after this probe shipped). The
      // packed build renders in milliseconds and is unaffected.
      const t = setTimeout(() => controller.abort(), 60_000);
      const res = await fetch(`${url}/`, {
        headers: installProof(workerSecret),
        signal: controller.signal,
      });
      clearTimeout(t);
      lastStatus = res.status;
      if (res.status < 500) return;
    } catch {
      // Not ready yet
    }
    await sleep(1000);
  }
  throw new Error(
    `Web responds on /api/health but page render fails (HTTP ${lastStatus || 'unreachable'}). ` +
      `Check the web log (${join(LOG_DIR, 'web.log')}) for the underlying error.`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export { CONFIG_DIR };
