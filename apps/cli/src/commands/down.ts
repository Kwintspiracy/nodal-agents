// down.ts — stop all background Nodal-Agents processes (runner, web, postgres)

import chalk from 'chalk';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  readPids,
  retainPids,
  clearPids,
  isPidAlive,
  killPidTree,
  waitForPidDead,
  sweepRecordedChildren,
  ProcessReading,
  recordedRoot,
  type PidFile,
  type ProcessRecord,
} from '../lib/processes.ts';
import { PG_DATA_DIR, readConfig } from '../lib/config.ts';
import { isPortBindable, pidListeningOnPort } from '../lib/ports.ts';
import { StateFileError } from '@nodal-agents/shared/state-files';
import type { ClaimVerdict } from '../lib/orphans.ts';
import {
  readPostmasterPid,
  postgresProcessesForDataDir,
  resolvePgCtl,
  stopOrphanPostgres,
} from '../lib/postgres.ts';
import {
  confirmRecordedPid,
  formatRefusal,
  unconfirmedIdentityNotice,
  type LiveProcess,
} from '../lib/pid-confirm.ts';

/** Everything a kill decision needs, read ONCE and shared by the whole run. */
export interface KillContext {
  pids: PidFile | null;
  /**
   * The one reading of the process table this `down` takes, handed to every
   * kill it makes (#1046): see `ProcessReading` for what it may vouch for, and
   * for how long.
   */
  reading: ProcessReading;
  ownedPostgresPids: ReadonlySet<number>;
  /**
   * Whether this platform can produce a process table AT ALL.
   *
   * Not the same as "the reading failed". Windows can and does; nothing else
   * here can, and refusing to stop the stack on a machine that was never going
   * to answer would break `down` on macOS and Linux outright to close a hole
   * that only exists where pids are recycled aggressively. Where no reading is
   * possible the old behaviour stands and the line says so — the identity was
   * not confirmed, and that is stated rather than implied.
   */
  tableAvailable: boolean;
  /**
   * What the evidence says about the pid the lockfile claims, three-valued:
   * `ours`, `not-ours` (a disproof was actually obtained) or `unknown`
   * (anything missing or unreadable). "Not proven ours" and "proven not ours"
   * license opposite actions (invariant #4): only the second may be treated as
   * a stranger.
   */
  postgresClaim: ClaimVerdict;
}

/** A reading's row in the shape `pid-confirm` reads, or undefined. */
function liveOf(reading: ProcessReading, pid: number): LiveProcess | undefined {
  const rec: ProcessRecord | undefined = reading.get(pid);
  return rec === undefined
    ? undefined
    : { pid: rec.pid, startedAt: rec.startedAt, name: rec.name ?? '' };
}

/**
 * What became of one recorded service pid. `refused` and `alive` are the two
 * outcomes where the process is still running and the record must outlive `down`.
 */
type KillOutcome = 'stopped' | 'gone' | 'refused' | 'alive';

/**
 * Stop one service by pid, tree and all, and report what actually happened.
 *
 * `process.kill(pid,'SIGTERM')` used to stand here, and it lied twice over on
 * Windows: it terminates only the named pid — in dev layout that's the cmd.exe
 * wrapper, leaving node.exe alive on :3000 — and it returns success either way,
 * so `down` printed "Stopped web" over a web that was still serving. Now the
 * whole tree is killed and the pid is re-probed before anything is claimed.
 */
async function killPid(pid: number, label: string, ctx: KillContext): Promise<KillOutcome> {
  if (!isPidAlive(pid)) {
    console.log(chalk.gray(`  ${label} (pid ${pid}) was already stopped`));
    return 'gone';
  }
  if (!ctx.tableAvailable) {
    console.log(chalk.gray(`  ${unconfirmedIdentityNotice(label, pid)}`));
    await killPidTree(pid, ctx.ownedPostgresPids);
    if (isPidAlive(pid)) {
      console.log(chalk.red(`  ${label} (pid ${pid}) is STILL RUNNING after SIGTERM then SIGKILL`));
      return 'alive';
    }
    console.log(chalk.green(`  Stopped ${label} (pid ${pid})`));
    return 'stopped';
  }

  // CONFIRM, then signal — never the other way round (issue #100).
  //
  // `down` read this number out of a file that may be days old and handed it
  // straight to a tree kill. Windows reuses pid numbers, so the number alone
  // said nothing about whether the process now carrying it is the service we
  // started; `recordServiceTree` now writes the creation tick and the
  // executable name next to it, and this is where they are spent.
  //
  // On a look taken after this `down`'s last signal, when the table answers
  // (rule 4 of `ProcessReading`): the reading taken at the start is older
  // than the kill of the runner, and the web can have exited and its number
  // been reused in that time. `killPidTree` judges on the same look.
  await ctx.reading.lookBeforeJudgingRoot();
  const verdict = confirmRecordedPid({
    recorded: recordedRoot(ctx.pids, pid),
    live: liveOf(ctx.reading, pid),
    tableRead: ctx.reading.answered,
    ownedPostgresPids: ctx.ownedPostgresPids,
  });
  if (!verdict.killable) {
    console.log(
      chalk.yellow(
        `  ${label} (pid ${pid}) was NOT stopped — ${verdict.detail}.\n` +
          `    Nodal-Agents does not kill a pid it cannot identify. Nothing was signalled.`,
      ),
    );
    process.stderr.write(`${formatRefusal(verdict)}\n`);
    if (verdict.code === 'IDENTITY_NOT_RECORDED') {
      // The one refusal that is a fact about the RECORD, not about the process:
      // a stack started by a version that wrote the pid before its identity, or
      // a start interrupted before the identity was written (#767). The pid is
      // kept on record and this is said again each run until it is gone. What
      // is never done is to name a kill command for a number nobody identified.
      console.log(
        chalk.yellow(
          `    Check what it is: powershell "Get-Process -Id ${pid} | Format-List Name,Path,StartTime"\n` +
            `    If it is the ${label} of this install, stop it yourself; \`nodal-agents up\` then records\n` +
            `    the new one with its identity.`,
        ),
      );
    }
    return 'refused';
  }
  // The record travels WITH the kill, and so does the reading that just
  // confirmed it (#1046). `killPidTree` used to take a reading of its own, with
  // a shorter budget; on a machine where the table needed 11 s to answer, that
  // second look timed out and this pid, identified a moment earlier, was
  // refused. The kill judges the root again on the same reading — it also
  // walks the tree there, and vetoes `/T` over a Postgres we cannot claim.
  await killPidTree(pid, ctx.ownedPostgresPids, {
    recorded: recordedRoot(ctx.pids, pid),
    reading: ctx.reading,
  });
  if (isPidAlive(pid)) {
    console.log(chalk.red(`  ${label} (pid ${pid}) is STILL RUNNING after SIGTERM then SIGKILL`));
    return 'alive';
  }
  console.log(chalk.green(`  Stopped ${label} (pid ${pid})`));
  return 'stopped';
}

/**
 * How long a graceful Postgres stop may take before `down` stops waiting on it.
 *
 * Generous: `pg_ctl stop -m fast` is normally a second or two, and a postmaster
 * winding down background workers can be slower. What this exists to rule out
 * is the UNBOUNDED case — a cluster in crash recovery, where the stop was
 * measured not returning at all (issue #127, closed by this budget rather than
 * deferred).
 */
const GRACEFUL_STOP_BUDGET_MS = 60_000;

/**
 * `pg.stop()`, with a deadline. True when it returned inside the budget —
 * including when it threw, which is a real answer and the caller's re-probe
 * knows what to do with it. False when the budget ran out first.
 *
 * The stop is not cancelled, because it cannot be: `pg_ctl` is a process and it
 * keeps going. What is abandoned is the WAIT.
 */
export async function stopWithinBudget(
  pg: { stop: () => Promise<void> },
  budgetMs: number,
): Promise<boolean> {
  return await Promise.race([
    pg
      .stop()
      .then(() => true)
      .catch(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), budgetMs)),
  ]);
}

/**
 * What became of Postgres. `alive`, `foreign`, `unconfirmed` and `no-pid` are
 * the outcomes where `down` did not stop it: the summary names the REASON and
 * `down` exits non-zero. `none` is a lockfile that was never there or names a
 * dead pid.
 *
 *   - `alive`: ours (the probe owns the pid) and still up after the stop;
 *   - `foreign`: a reading was taken and the pid is NOT this install's
 *     postmaster (a process that inherited the number of a dead one);
 *   - `unconfirmed`: nothing could confirm it either way (macOS, no proof);
 *   - `no-pid`: the lockfile names no readable pid (or another data dir).
 */
export type PostgresOutcome = 'stopped' | 'none' | 'alive' | 'foreign' | 'unconfirmed' | 'no-pid';

/**
 * Why a service is still there after `down`: one vocabulary for the summary,
 * for `reset` and for `update`.
 *
 * `unrecorded`: the record of the processes could not be read, so nothing
 * identifies the service's pid, and its port is held (or, when the config
 * cannot be read either, nothing says which port to look at). It may be this
 * install's runner or web, still running: it is named, never counted as
 * stopped.
 */
export type UnstoppedReason =
  | 'running'
  | 'unidentified'
  | 'foreign'
  | 'unconfirmed'
  | 'no-pid'
  | 'unrecorded';

export interface UnstoppedService {
  service: 'runner' | 'web' | 'postgres';
  pid: number | null;
  reason: UnstoppedReason;
}

/** One line per unstopped service, saying what is KNOWN, not more. */
export function describeUnstopped(u: UnstoppedService): string {
  const who = u.pid === null ? u.service : `${u.service} (pid ${u.pid})`;
  switch (u.reason) {
    case 'running':
      return `${who}: still running after the stop`;
    case 'unidentified':
      return `${who}: nothing identifies it, so it was not signalled`;
    case 'foreign':
      return `${who}: postmaster.pid names a process that is not this install's postmaster; not signalled`;
    case 'unconfirmed':
      return `${who}: could not be confirmed as this install's postmaster; not signalled`;
    case 'no-pid':
      return `${who}: postmaster.pid names no readable pid (or another data dir); nothing to signal`;
    case 'unrecorded':
      return `${who}: the record of the processes is unusable and its port is held (or unknown); nothing identifies it, so it was not signalled`;
  }
}

/** A quoted PowerShell literal: single quotes, an inner apostrophe doubled. */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** The read-only look at a pid, in the user's default shell. */
export function inspectPidCommand(pid: number): string {
  return process.platform === 'win32'
    ? `powershell "Get-Process -Id ${pid} | Format-List Name,Path,StartTime"`
    : `ps -p ${pid} -o pid,lstart,command`;
}

/**
 * How to stop THIS install's Postgres by hand, as lines that run as printed in
 * the user's default shell: PowerShell on Windows (a quoted string in command
 * position is an expression there, hence the `&` call operator), sh elsewhere.
 * `down` never does it: it is for a user who recognises the cluster.
 */
export async function postgresStopByHandLines(pgPid: number | null): Promise<string[]> {
  const win = process.platform === 'win32';
  const pgCtl = await resolvePgCtl();
  const lines: string[] = [];
  let n = 1;
  if (pgCtl === null) {
    lines.push('    (the bundled pg_ctl was not found on this machine)');
  } else if (win) {
    lines.push(
      `    ${n++}. (PowerShell) & ${psLiteral(pgCtl)} stop -D ${psLiteral(PG_DATA_DIR)} -m fast`,
    );
  } else {
    lines.push(`    ${n++}. "${pgCtl}" stop -D "${PG_DATA_DIR}" -m fast`);
    lines.push('       (pg_ctl refuses to run as root: use the account that started Nodal-Agents)');
  }
  if (pgPid !== null) {
    lines.push(
      `    ${n++}. as a last resort: ${win ? `powershell Stop-Process -Id ${pgPid} -Force` : `kill ${pgPid}`}`,
    );
  }
  return lines;
}

/**
 * The refusal text for a postmaster `down` will not signal: what was found, how
 * to look at it, and — IF the user recognises it as this install's cluster —
 * exactly how to stop it themselves.
 */
async function postgresRefusalText(pgPid: number, claim: ClaimVerdict): Promise<string> {
  if (claim.verdict === 'not-ours') {
    // A disproof was obtained: this is a stranger. Nothing of this install runs
    // on the data dir, so there is nothing to stop by hand, and no kill command
    // is printed for a process that is not ours to stop.
    return (
      `  postgres (pid ${pgPid}) was NOT stopped — postmaster.pid names it, but it is NOT this\n` +
      `    install's postmaster (${claim.reason}).\n` +
      `    Nothing was signalled, and nothing of this install runs on ${PG_DATA_DIR}.\n` +
      `    The lockfile is stale: ${join(PG_DATA_DIR, 'postmaster.pid')} can be deleted; the process is not touched.`
    );
  }
  return (
    `  postgres (pid ${pgPid}) was NOT stopped — postmaster.pid names it, but nothing could confirm\n` +
    `    it belongs to ${PG_DATA_DIR} (${claim.reason}).\n` +
    `    Nothing was signalled. Look at it first:\n` +
    `      ${inspectPidCommand(pgPid)}\n` +
    `    If you recognise it as THIS install's cluster, stop it yourself:\n` +
    `${(await postgresStopByHandLines(pgPid)).join('\n')}\n` +
    `    \`nodal-agents down\` will keep refusing this pid until its ownership can be proven\n` +
    `    (on macOS there is no such proof yet: #840).`
  );
}

/**
 * Stop the embedded Postgres gracefully via `pg.stop()` (which invokes
 * `pg_ctl stop -m fast`). A clean shutdown releases the Win32 shared-memory
 * section properly; a hard SIGTERM/SIGKILL on the postmaster pid leaves
 * orphaned kernel objects and the next `up` then fails with "pre-existing
 * shared memory block is still in use" until the machine reboots.
 *
 * Returns true if a stop was attempted (postmaster.pid existed), false if
 * Postgres wasn't running per its lockfile.
 */
export async function stopPostgresGracefully(ctx: KillContext): Promise<PostgresOutcome> {
  const pidFile = join(PG_DATA_DIR, 'postmaster.pid');
  if (!existsSync(pidFile)) return 'none';

  // Captured BEFORE the stop: pg.stop() removes the lockfile, so afterwards
  // there is nothing left to read the pid from.
  const pgPid = readPostmasterPid(PG_DATA_DIR);

  // Is that pid CONFIRMED ours? `pg_ctl stop` re-reads the lockfile and signals
  // WHATEVER pid it names, so the question is settled BEFORE it is asked: the
  // same rule as runner and web, a pid nothing identifies is never signalled.
  //
  // The probe answers three ways, and two of them are refusals:
  //   - owned: the data dir claims the pid and a fresh reading agrees;
  //   - not-ours: a DISPROOF was obtained (the pid is not a postgres, both dates
  //     are known and disagree, or the kernel says it runs out of another
  //     directory): the lockfile names somebody else's process;
  //   - unknown: anything missing or unreadable (no table, no creation date, no
  //     lockfile start time, a question the platform cannot answer). A missing
  //     date is never a mismatch. `owned` stays empty; an empty set is an
  //     answer, not a licence.
  // A lockfile whose pid is not even alive has nothing left to signal.
  if (pgPid === null) {
    // A lockfile with no readable pid names nothing to stop; claiming "Stopped"
    // over it would be the lie the re-probe below exists to prevent.
    console.log(
      chalk.yellow(
        `  postgres was NOT stopped — ${pidFile} exists but names no pid.\n` +
          '    Nothing was signalled.',
      ),
    );
    process.stderr.write(`KILL_REFUSED code=POSTGRES_UNCONFIRMED lockfile=${pidFile}\n`);
    return 'no-pid';
  }
  const confirmed = ctx.ownedPostgresPids.has(pgPid);
  if (!confirmed) {
    if (!isPidAlive(pgPid)) {
      console.log(
        chalk.gray(`  postgres (pid ${pgPid}) was already stopped (stale postmaster.pid left)`),
      );
      return 'none';
    }
    console.log(chalk.yellow(await postgresRefusalText(pgPid, ctx.postgresClaim)));
    const foreign = ctx.postgresClaim.verdict === 'not-ours';
    const code = foreign ? 'FOREIGN_POSTGRES' : 'POSTGRES_UNCONFIRMED';
    process.stderr.write(`KILL_REFUSED code=${code} pid=${pgPid} lockfile=${pidFile}\n`);
    return foreign ? 'foreign' : 'unconfirmed';
  }

  try {
    // `pg_ctl stop -m fast` against the pid the lockfile names — the same stop
    // `up` uses for an orphan and the cluster handle uses for its own. A fresh
    // `EmbeddedPostgres` handle used to stand here, and its `.stop()` opens with
    // `if (!this.process) return;`: a handle that never started the cluster has
    // no process, so `down` — which is always a different process from the
    // `up` that started Postgres — signalled NOTHING and then reported
    // "STILL RUNNING" fifteen seconds later (#767; the same defect as R3 in
    // `stopOrphanPostgres`, left unfixed in this one caller).
    //
    // `pgPid` is OWNED here (checked above); `stopOrphanPostgres` re-checks that
    // the lockfile still names it, so a lockfile that changed meanwhile is not obeyed.
    const pg = {
      stop: async (): Promise<void> => {
        if (pgPid !== null) await stopOrphanPostgres(pgPid, PG_DATA_DIR);
      },
    };
    // BOUNDED. `pg_ctl stop -m fast` returns once the postmaster has rolled
    // back and detached its shared memory, and a postmaster in CRASH RECOVERY
    // does not get there quickly — measured not returning at all within 60s on
    // GitHub's Linux runner, after a backend had been killed from outside
    // (`postgres-logging.pg.test.ts`, 2026-09-16). Unbounded, that is a `down`
    // that sits in the user's terminal saying nothing, forever.
    //
    // Past the budget the stop is abandoned, not retried harder: the re-probe
    // below is already the part that decides what to claim, and it has the
    // right message for a Postgres that is still up — including the force-kill
    // command, printed only for a pid we confirmed.
    if (!(await stopWithinBudget(pg, GRACEFUL_STOP_BUDGET_MS))) {
      console.log(
        chalk.yellow(
          `  postgres (pid ${pgPid ?? 'unknown'}) did not finish a graceful stop within ` +
            `${GRACEFUL_STOP_BUDGET_MS / 1000}s.\n` +
            `    A postmaster that is recovering from a crashed backend can take longer than\n` +
            `    that. Nothing else was signalled; what it is doing now is reported below.`,
        ),
      );
    }

    // RE-PROBE before claiming anything. `pg.stop()` resolving means pg_ctl was
    // invoked, not that the postmaster is gone — and this is the one service
    // whose survival poisons the NEXT boot, because a live postmaster keeps the
    // Win32 shared-memory section attached to the data dir and the next `up`
    // then dies on FATAL "pre-existing shared memory block is still in use".
    // Claiming "Stopped postgres (graceful)" over a postgres that is still
    // running is exactly the lie this file's header says was fixed for
    // runner/web, and it sent a real diagnosis down the wrong path on
    // 2026-08-20. Same discipline as killPid above: verify, then speak.
    // …but give it a moment to actually go. `pg_ctl stop -m fast` returns once
    // the signal is delivered, not once the postmaster has finished rolling back
    // and detaching its shared memory — a second or two on a busy machine, more
    // while background workers wind down. Probing the instant it returns made
    // `down` announce a stuck Postgres, in red, with a Stop-Process command to
    // run, three times out of three in an external validation on 2026-08-21 —
    // and all three pids were gone seconds later.
    //
    // A warning that cries wolf is worse than none: this same message DOES
    // report a real, boot-poisoning failure, and it only keeps that weight if it
    // never fires on a Postgres that was merely still on its way out.
    const pgGone = pgPid === null || (await waitForPidDead(pgPid, 15_000));
    if (!pgGone) {
      // The command is printed only for a pid we CONFIRMED (the refusal above
      // returned for any other): handing the user a force-kill for a number
      // nobody identified is the same defect as making the kill ourselves, one
      // indirection removed (#100, path 3).
      const killCmd =
        process.platform === 'win32'
          ? `powershell Stop-Process -Id ${pgPid} -Force`
          : `kill -9 ${pgPid}`;
      console.log(
        chalk.red(
          `  postgres (pid ${pgPid}) is STILL RUNNING after a graceful stop\n` +
            `    It holds the shared-memory block for the data dir, so the next ` +
            `\`up\` will fail.\n` +
            `    Fix: ${killCmd}`,
        ),
      );
      return 'alive';
    }

    console.log(chalk.green('  Stopped postgres (graceful)'));
    return 'stopped';
  } catch (err) {
    console.log(chalk.red(`  Failed to stop postgres gracefully: ${String(err)}`));
    return isPidAlive(pgPid) ? 'alive' : 'stopped';
  }
}

/**
 * Runner and web, when the record that identifies them could not be read: each
 * one whose configured port is held is named (`unrecorded`), with the pid
 * listening there when the platform can say it. Nothing is signalled: a port
 * holder is not proven to be ours. When the config cannot be read either,
 * nothing says which ports to look at, and both are named.
 */
async function unrecordedServices(): Promise<UnstoppedService[]> {
  let ports: { runner: number; web: number } | null = null;
  try {
    ports = readConfig()?.ports ?? null;
  } catch (err) {
    console.log(chalk.red(`  ${err instanceof Error ? err.message : String(err)}`));
  }
  const out: UnstoppedService[] = [];
  for (const service of ['runner', 'web'] as const) {
    if (ports === null) {
      out.push({ service, pid: null, reason: 'unrecorded' });
      continue;
    }
    if (await isPortBindable(service, ports[service])) continue;
    out.push({ service, pid: await pidListeningOnPort(ports[service]), reason: 'unrecorded' });
  }
  return out;
}

/**
 * What `runDown` leaves behind: the services that are still there because they
 * were refused or would not die, each with its REASON. Empty means everything
 * is stopped.
 */
export interface DownResult {
  unstopped: UnstoppedService[];
}

/**
 * Stop runner, web, and embedded Postgres. Runner+web PIDs are read from
 * ~/.nodalai/pids/processes.json; Postgres is stopped via `pg_ctl stop`
 * (NEVER via raw kill — see stopPostgresGracefully for the rationale).
 *
 * The summary and the result come from ONE rule applied to every service: a
 * service that was refused or is still alive is named, never counted as
 * stopped, and the caller gets it back so the process can exit non-zero.
 */
export async function runDown(): Promise<DownResult> {
  // The record is what identifies runner and web; it is not what makes the
  // stop possible. An unusable record is SAID (its reader's error names the
  // file and what is wrong), and the stop goes on with what the probes below
  // prove: the process table, the ownership of this folder's database, and
  // which ports are held. Its end replaces the record, a derived file
  // (`PROCESSES_FILE_SPEC`, kind `derived`).
  let pids: PidFile | null = null;
  let recordUnusable = false;
  try {
    pids = readPids();
  } catch (err) {
    if (!(err instanceof StateFileError)) throw err;
    recordUnusable = true;
    console.log(chalk.red(`  ${err.message.replace(/\n/g, '\n  ')}`));
    console.log(
      chalk.yellow(
        '  Going on without it: the database of this folder is identified without the record; ' +
          'a runner or web still holding its port is named below, not signalled.',
      ),
    );
  }

  // ONE reading of the process table and ONE of postgres ownership, shared by
  // every decision below — the kills included (#1046). Two readings would let a
  // pid be refused by the first and accepted by the second — the shape of the
  // pass-4 finding on #98 — or, the other way round, accepted by the first and
  // refused because the second did not answer in time.
  const pgReading = await postgresProcessesForDataDir();
  const ctx: KillContext = {
    pids,
    tableAvailable: process.platform === 'win32',
    reading: await ProcessReading.take(),
    ownedPostgresPids: new Set(pgReading.owned),
    postgresClaim: pgReading.claim,
  };

  let stopped = 0;

  // Pids still running when `down` is done. They stay on record: erasing the
  // handle on a stack that is still up is what turned a refusal into "No
  // running Nodal-Agents processes found" (#767).
  const survivors = new Set<number>();
  const unstopped: UnstoppedService[] = [];
  for (const [label, pid] of [
    ['runner', pids?.runner],
    ['web', pids?.web],
  ] as const) {
    if (!pid) continue;
    const outcome = await killPid(pid, label, ctx);
    if (outcome === 'stopped') stopped++;
    if (outcome === 'refused' || outcome === 'alive') {
      survivors.add(pid);
      unstopped.push({
        service: label,
        pid,
        reason: outcome === 'alive' ? 'running' : 'unidentified',
      });
    }
  }
  if (recordUnusable) unstopped.push(...(await unrecordedServices()));

  // The tree recorded at startup, when every parent/child link still existed.
  // `down` usually reaches everything through killPidTree, but not always: a
  // Next dev server outlives the launcher that spawned it, and after
  // `up --detach` the CLI that owned the tree is long gone.
  const swept = await sweepRecordedChildren(pids?.children ?? [], ctx.ownedPostgresPids);
  if (swept.length > 0) {
    console.log(chalk.green(`  Stopped ${swept.length} background worker(s) left behind`));
    stopped += swept.length;
  }

  // Read before the stop: a clean stop removes the lockfile.
  const postgresPid = readPostmasterPid(PG_DATA_DIR);
  const postgres = await stopPostgresGracefully(ctx);
  if (postgres === 'stopped') stopped++;
  if (postgres === 'alive') {
    unstopped.push({ service: 'postgres', pid: postgresPid, reason: 'running' });
  } else if (postgres === 'foreign' || postgres === 'unconfirmed' || postgres === 'no-pid') {
    unstopped.push({ service: 'postgres', pid: postgresPid, reason: postgres });
  }

  // A record that cannot be written (a folder that cannot keep it private) is
  // said, and does not undo what was stopped: `down` is what a person runs
  // after `up` refused such a folder, and it must work there.
  try {
    if (pids !== null && survivors.size > 0) retainPids(pids, survivors);
    else clearPids();
  } catch (err) {
    if (!(err instanceof StateFileError)) throw err;
    console.log(chalk.red(`  ${err.message}`));
    console.log(
      chalk.yellow(
        '  What is listed above was stopped; the record of the processes was not updated.',
      ),
    );
  }

  if (unstopped.length > 0) {
    // Said instead of "stopped" / "No running … found": either would be false.
    console.log(
      chalk.red(
        `\n  NOT everything was stopped:\n` +
          unstopped.map((u) => `    - ${describeUnstopped(u)}`).join('\n') +
          '\n  See above for what to do.' +
          (recordUnusable ? '' : ' The pids of runner and web stay on record.'),
      ),
    );
    return { unstopped };
  }

  if (stopped === 0) {
    console.log(chalk.yellow('No running Nodal-Agents processes found.'));
    return { unstopped };
  }

  console.log(chalk.green('\n  Nodal-Agents stopped.'));
  return { unstopped };
}
