// down.ts — stop all background Nodal-Agents processes (runner, web, postgres)

import chalk from 'chalk';
import { join } from 'node:path';
import {
  readPids,
  retainPids,
  clearPids,
  isPidAlive,
  killPidTree,
  sweepRecordedChildren,
  ProcessReading,
  recordedRoot,
  type PidFile,
  type ProcessRecord,
} from '../lib/processes.ts';
import { PG_DATA_DIR } from '../lib/config.ts';
import type { ClaimVerdict } from '../lib/orphans.ts';
import {
  readPostmasterPid,
  postgresProcessesForDataDir,
  resolvePgCtl,
  stopCluster,
  CLUSTER_STOP_BUDGET_MS,
  type StopDeps,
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
 * What became of Postgres: `stopCluster`'s result, in `down`'s words. Every
 * outcome but `stopped` and `none` is one where `down` did not stop it: the
 * summary names the REASON and `down` exits non-zero. `none` is a lockfile
 * that was never there or names a dead pid.
 *
 *   - `alive`: ours (the probe owns the pid) and still up after the stop;
 *   - `foreign`: a reading was taken and the pid is NOT this install's
 *     postmaster (a process that inherited the number of a dead one);
 *   - `unconfirmed`: nothing could confirm it either way (macOS, no proof);
 *   - `no-pid`: the lockfile names no readable pid (or another data dir);
 *   - `root`: this `down` runs as root, and pg_ctl refuses to;
 *   - `refused`: pg_ctl answered no, could not be run, or the lockfile
 *     changed between the decision and the stop;
 *   - `unknown`: the state of the data directory could not be read.
 */
export type PostgresOutcome =
  | 'stopped'
  | 'none'
  | 'alive'
  | 'foreign'
  | 'unconfirmed'
  | 'no-pid'
  | 'root'
  | 'refused'
  | 'unknown';

/** Why a service is still there after `down`: one vocabulary for the summary and for `reset`. */
export type UnstoppedReason =
  | 'running'
  | 'unidentified'
  | 'foreign'
  | 'unconfirmed'
  | 'no-pid'
  | 'root'
  | 'refused'
  | 'unknown';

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
    case 'root':
      return `${who}: pg_ctl refuses to run as root; not signalled. Run \`nodal-agents down\` from the account that started it`;
    case 'refused':
      return `${who}: pg_ctl did not stop it (see above)`;
    case 'unknown':
      return `${who}: its state could not be read (see above)`;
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
 * Stop the embedded Postgres through the one stop (`stopCluster`): `pg_ctl
 * stop -m fast` on a postmaster proven to be this install's, within
 * CLUSTER_STOP_BUDGET_MS, then the state read again. A clean shutdown releases
 * the Win32 shared-memory section; a hard kill leaves it orphaned and the next
 * `up` fails with "pre-existing shared memory block is still in use".
 *
 * The ownership is `down`'s ONE reading (the KillContext), handed to the stop:
 * runner, web, the sweep and Postgres are judged on the same evidence.
 * What comes back is said here, and mapped to `down`'s outcomes; every outcome
 * but `stopped` and `none` makes `down` exit non-zero.
 */
export async function stopPostgresGracefully(
  ctx: KillContext,
  deps: Omit<StopDeps, 'ownership'> = {},
): Promise<PostgresOutcome> {
  const pidFile = join(PG_DATA_DIR, 'postmaster.pid');
  // Intention: whatever runs in the folder (`stopCluster`, `only` left null).
  const result = await stopCluster(PG_DATA_DIR, CLUSTER_STOP_BUDGET_MS, {
    ...deps,
    ownership: async () => ({ owned: ctx.ownedPostgresPids, claim: ctx.postgresClaim }),
  });
  switch (result.state) {
    case 'absent': {
      // A lockfile whose pid has exited: said, as before. No lockfile: nothing
      // was running, nothing to say (the summary says it).
      const stale = readPostmasterPid(PG_DATA_DIR);
      if (stale !== null) {
        console.log(
          chalk.gray(`  postgres (pid ${stale}) was already stopped (stale postmaster.pid left)`),
        );
      }
      return 'none';
    }
    case 'stopped':
      console.log(chalk.green('  Stopped postgres (graceful)'));
      return 'stopped';
    case 'still-running': {
      // The command is printed only for a pid we CONFIRMED: stopCluster asks
      // pg_ctl for nothing else. Handing the user a force-kill for a number
      // nobody identified is the same defect as making the kill ourselves, one
      // indirection removed (#100, path 3).
      const killCmd =
        process.platform === 'win32'
          ? `powershell Stop-Process -Id ${result.pid} -Force`
          : `kill -9 ${result.pid}`;
      console.log(
        chalk.red(
          `  postgres (pid ${result.pid}) is STILL RUNNING ${result.budgetMs / 1000}s after a graceful stop\n` +
            `    A postmaster recovering from a crashed backend can take longer than that.\n` +
            `    It holds the shared-memory block for the data dir, so the next ` +
            `\`up\` will fail.\n` +
            `    Fix: ${killCmd}`,
        ),
      );
      return 'alive';
    }
    case 'unknown':
      console.log(
        chalk.red(
          `  postgres was NOT confirmed stopped: the state of ${PG_DATA_DIR} could not be read ` +
            `(${result.reason}).\n` +
            `    ${result.stopRequested ? 'A stop had been requested.' : 'Nothing was signalled.'}`,
        ),
      );
      return 'unknown';
    case 'refused':
      switch (result.code) {
        case 'NO_PID':
          console.log(
            chalk.yellow(
              `  postgres was NOT stopped — ${pidFile} names no readable pid for this data dir.\n` +
                '    Nothing was signalled.',
            ),
          );
          return 'no-pid';
        case 'FOREIGN':
        case 'UNCONFIRMED':
          console.log(chalk.yellow(await postgresRefusalText(result.pid ?? 0, ctx.postgresClaim)));
          return result.code === 'FOREIGN' ? 'foreign' : 'unconfirmed';
        case 'ROOT':
          console.log(
            chalk.yellow(
              `  postgres (pid ${result.pid ?? 'unknown'}) was NOT stopped — pg_ctl refuses to run ` +
                'as root.\n    Nothing was signalled. Run `nodal-agents down` from the account ' +
                'that started Nodal-Agents.',
            ),
          );
          return 'root';
        case 'LOCKFILE_CHANGED':
        case 'PG_CTL_NOT_FOUND':
        case 'PG_CTL_REFUSED':
          console.log(
            chalk.red(
              `  postgres (pid ${result.pid ?? 'unknown'}) was NOT stopped — ${result.detail}.\n` +
                `    What else to do:\n${(await postgresStopByHandLines(result.pid)).join('\n')}`,
            ),
          );
          return 'refused';
      }
  }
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
  const pids = readPids();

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

  // The tree recorded at startup, when every parent/child link still existed.
  // `down` usually reaches everything through killPidTree, but not always: a
  // Next dev server outlives the launcher that spawned it, and after
  // `up --detach` the CLI that owned the tree is long gone.
  const swept = await sweepRecordedChildren(pids, ctx.ownedPostgresPids);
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
  } else if (postgres !== 'stopped' && postgres !== 'none') {
    unstopped.push({ service: 'postgres', pid: postgresPid, reason: postgres });
  }

  if (pids !== null && survivors.size > 0) retainPids(pids, survivors);
  else clearPids();

  if (unstopped.length > 0) {
    // Said instead of "stopped" / "No running … found": either would be false.
    console.log(
      chalk.red(
        `\n  NOT everything was stopped:\n` +
          unstopped.map((u) => `    - ${describeUnstopped(u)}`).join('\n') +
          '\n  See above for what to do. The pids of runner and web stay on record.',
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
