// postgres-launch.ts — the ONE way Nodal launches Postgres's own programs:
// `initdb`, `pg_ctl start`, `pg_ctl stop`, and, on Windows, the question put
// to the system shell before either of the first two (#1263).
//
// The embedded-postgres package used to start the cluster itself: it spawned
// `postgres -D …` as a CHILD of the launcher, with no `windowsHide`, and its
// `stop()` waited for an `exit` event that could have happened already (#1281).
// It now only says where the binaries are (`importEmbeddedPostgresBinaries`);
// everything that runs is run from here, through `launch`.
//
// ## What every launch is (one function, `launchOptions`)
//
// Hidden (`windowsHide`), never detached, never handed this process's own
// standard streams. On Windows, no stdio entry is a descriptor at all: libuv
// gives a console program a console of its own, without a window, only when
// it is spawned with `windowsHide` AND no stdio entry is an inherited
// descriptor — `src/win/process.c` l.1034-1042 in libuv v1.52.1 (l.1024-1031
// in v1.50.0, the same code): `UV_PROCESS_WINDOWS_HIDE` sets `CREATE_NO_WINDOW` unless some
// `stdio[i].flags & UV_INHERIT_FD`. A program given an inherited descriptor
// shares the launcher's console, or, from a launcher with none, gets a NEW
// console, and that console has a window (measured, run 50399271054). So on
// Windows the output of every launch is a pair of pipes.
//
// POSIX has no such window, and `pg_ctl start` there needs its output to be a
// FILE: it runs `exec "<postgres>" … < /dev/null 2>&1` through `/bin/sh -c`
// (pg_ctl.c l.490-497, REL_18_STABLE) when no `-l` is given, so the postmaster
// inherits pg_ctl's standard output for as long as it lives; a pipe would be
// held by the server long after Nodal stopped reading it. The file is the
// cluster's start log, opened by Nodal (`START_LOG_NAME`).
//
// ## Why the two start forms differ (a fact of each system, not a case)
//
// POSIX (measured as "a3", runs 50395550343 and 50409792417): the working
// directory is the folder of the binaries and the server is named
// `-p ./postgres`; the data directory reaches pg_ctl as PGDATA, never as `-D`.
// pg_ctl's shell line (l.490-494) then holds `./postgres`, the port and
// `/dev/null`: nothing of the person's folders reaches a shell when the
// database starts.
//
// Windows (measured as "w" then "wp", runs 50399271054 and 50409792417): the
// working directory is the cluster's log folder and the start log is
// `-l postgres.log`, a constant relative name; no `-p`. pg_ctl's line is
// `"<COMSPEC>" /C ""<postgres>" … < "nul" >> "postgres.log" 2>&1"`
// (l.556-561), and `<postgres>` is the folder of the binaries: on Windows that
// folder reaches the shell at EVERY start whatever Nodal does, because the
// postmaster itself runs `"<its own path>" -V` through `popen` at every start
// (postmaster.c l.1470-1475 under EXEC_BACKEND; exec.c l.330 and 360; popen is
// `pgwin32_popen`, port.h l.361-368, which wraps the command in one more pair
// of quotes, system.c l.86-108, and hands it to the CRT's `_popen`, which runs
// `<COMSPEC> /c <command>`, COMSPEC read from the environment, `cmd.exe` when
// unset: UCRT popen.cpp l.156-166, 268-298). Hence the question below.
//
// ## The folder of the binaries, refused before any launch
//
// The rule, one on every system: before launching a Postgres program that
// hands the folder of its binaries to the system shell, Nodal ASKS that shell
// how it reads the folder, the way Postgres hands it over, with the launch's
// environment, and refuses a name it gives back otherwise, naming it
// (`refuseFolderTheShellRewrites`). No pattern decides what the shell
// rewrites: that depends on the shell, its settings and the environment, and
// only the shell knows. One thing is checked before asking, for the whole
// line Nodal composes: a name, or a path of the program it would run, that the
// shell would not leave as it is is refused without being handed to it
// (`shellWouldRunFrom`). Every form it looks for but one is a form the shell
// always rewrites, so the question would refuse it anyway; the one, `$[`, is
// left as it is by dash and ash, and is refused there too (at a creation only:
// an existing database is never refused by its folder's name).
//   · Windows: `<COMSPEC> /c` with the line `pgwin32_popen` builds, at the
//     creation AND at every start (pg_ctl, and the postmaster itself). What
//     `cmd` rewrites depends on the environment and on the machine's settings
//     (a defined `%NAME%`, `%CD%`, `!NAME!` when delayed expansion is on in
//     the registry). Measured over 84 folders x settings (run 50409792417):
//     rewritten and failing 28/28, unchanged and working 50, unchanged and
//     failing 6 (all outside the ANSI code page, #1231), rewritten and
//     working 0.
//   · POSIX: `/bin/sh -c`, which `popen` runs, with the path inside double
//     quotes as initdb writes it (`popen("\"<path>\" -V")`, exec.c l.330, 360;
//     `"<path>" --boot …`, initdb.c l.1612, 3113), given to the shell's own
//     `printf`. At the creation only: at a start, a3 hands nothing of the
//     folder to a shell.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { programFolderProblem } from '@nodal-agents/shared/program-folder';
import { importEmbeddedPostgresBinaries } from './embedded-postgres-module.ts';

/** The most of one program's output, or of one log file, that is ever read. */
export const READ_BOUND_BYTES = 16 * 1024;

/**
 * The most of a failed start's text that is shown: the sources end to end, in
 * their order, the END kept. The longest measured (no `pg_wal`: the start log
 * and the collector's file, run 50399271054) is about 1.2 KB.
 */
export const START_FAILURE_TEXT_MAX_BYTES = 4096;

/**
 * How long the system shell has to answer the question about the folder.
 * Not measured as a limit: it answered in 57 to 78 ms on every case of run
 * 50409792417. A shell that does not answer in 15 s is said, and stops the
 * start.
 */
export const SHELL_QUESTION_TIMEOUT_MS = 15_000;

/**
 * pg_ctl's own wait for the server to be ready (`-t`). The budget the old
 * start had (READY_TIMEOUT_MS): a first start on a cold Windows machine
 * replays WAL.
 */
export const PG_CTL_START_TIMEOUT_S = 180;

/**
 * Nodal's bound on initdb. Not a measurement: no bound existed before, and a
 * creation that never returns must be said rather than waited on forever.
 */
export const INITDB_BOUND_MS = 600_000;

/**
 * The start log: what the postmaster writes before its logging collector takes
 * over, and, on POSIX, what pg_ctl itself says. One constant relative name in
 * the cluster's log folder, next to the collector's `postgresql-<day>.log`.
 */
export const START_LOG_NAME = 'postgres.log';

/**
 * How long, after a program has exited, its pipes are still read: what it
 * wrote just before exiting can arrive a moment later. On Windows, cmd and the
 * server inherit pg_ctl's pipes (`InheritStdHandles`, pg_ctl.c l.1744-1756) and
 * hold them while the server lives, so the pipes are let go after this, not
 * read to their end (measured: closed about 1.4 s after pg_ctl exited, run
 * 50409792417).
 */
const PIPE_GRACE_MS = 200;

/** Where Postgres's programs are, as the package's `binary.js` says. */
export interface ClusterBinaries {
  /** The folder of the binaries. */
  bin: string;
  initdb: string;
  pgCtl: string;
  postgres: string;
}

export async function clusterBinaries(): Promise<ClusterBinaries> {
  const found = await importEmbeddedPostgresBinaries();
  const pick = (name: 'initdb' | 'pg_ctl' | 'postgres'): string => {
    const value = found?.[name];
    if (typeof value !== 'string' || value === '') {
      throw new Error(
        `EMBEDDED_POSTGRES_BINARY_UNKNOWN: the embedded-postgres package gave no path for ${name}`,
      );
    }
    return value;
  };
  const pgCtl = pick('pg_ctl');
  return { bin: dirname(pgCtl), initdb: pick('initdb'), pgCtl, postgres: pick('postgres') };
}

/**
 * The environment of every launch for the cluster in `dataDir`: this process's
 * own, the data directory as PGDATA (never on a command line), and messages in
 * the C locale, as the package gave them (it set LC_MESSAGES to an English
 * locale). The shell question is asked with THIS environment: a `%NAME%` is
 * rewritten only when NAME is defined in the environment the shell is given.
 */
export function launchEnv(dataDir: string): NodeJS.ProcessEnv {
  return { ...process.env, PGDATA: dataDir, LC_MESSAGES: 'C' };
}

/** What a launch writes to. */
export type LaunchOutput = { kind: 'pipes' } | { kind: 'file'; fd: number };

export interface LaunchSpec {
  file: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  output: LaunchOutput;
  /** Nodal's bound: past it, the program is ended through its handle. */
  boundMs: number;
  /** When it fires, the program is ended through its handle, as at the bound. */
  end?: AbortSignal;
  /** The arguments go to the command line as written (the shell question). */
  verbatimArguments?: boolean;
}

export interface LaunchOutcome {
  /** null when it ended on a signal, was ended through its handle, or never started. */
  exitCode: number | null;
  /** What it wrote on its pipes, both streams in arrival order, the last READ_BOUND_BYTES. */
  text: string;
  /** Its standard output alone, the last READ_BOUND_BYTES. */
  stdout: string;
  /** The bound came first: Nodal ended the program through its handle. */
  boundReached: boolean;
  /** It could not be started at all. */
  startError: Error | null;
  ms: number;
}

export type Spawner = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

/**
 * The options of EVERY launch, in one place: hidden, never detached, and an
 * output that is never this process's own (see the header). A file output on
 * Windows is refused: there it would take the hidden console away.
 */
export function launchOptions(spec: LaunchSpec): SpawnOptions {
  if (spec.output.kind === 'file' && process.platform === 'win32') {
    throw new Error(
      'POSTGRES_LAUNCH_FILE_OUTPUT_ON_WINDOWS: on Windows a launch writes to pipes, never to an ' +
        'inherited descriptor (libuv src/win/process.c, UV_INHERIT_FD)',
    );
  }
  return {
    cwd: spec.cwd,
    env: spec.env,
    stdio:
      spec.output.kind === 'pipes'
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', spec.output.fd, spec.output.fd],
    windowsHide: true,
    detached: false,
    ...(spec.verbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
  };
}

/** The last `bound` bytes of what was pushed. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly bound: number) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - (this.chunks[0]?.length ?? 0) >= this.bound && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }
  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.bound)).toString('utf8');
  }
}

/** How long a program ended at its bound has to report its exit. */
const KILL_REPORT_MS = 5_000;

/**
 * Run one of Postgres's programs, through `launchOptions`, to its exit or to
 * Nodal's bound. Never throws: a program that cannot start is `startError`.
 */
export async function launch(spec: LaunchSpec, spawner: Spawner = spawn): Promise<LaunchOutcome> {
  const t0 = Date.now();
  const merged = new Tail(READ_BOUND_BYTES);
  const out = new Tail(READ_BOUND_BYTES);
  let child: ChildProcess;
  try {
    child = spawner(spec.file, [...spec.args], launchOptions(spec));
  } catch (err) {
    return {
      exitCode: null,
      text: '',
      stdout: '',
      boundReached: false,
      startError: err instanceof Error ? err : new Error(String(err)),
      ms: Date.now() - t0,
    };
  }
  child.stdout?.on('data', (chunk: Buffer) => {
    merged.push(chunk);
    out.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => merged.push(chunk));
  return await new Promise<LaunchOutcome>((resolve) => {
    let settled = false;
    let boundReached = false;
    let ended = false;
    let reportTimer: NodeJS.Timeout | null = null;
    const settle = (exitCode: number | null, startError: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(boundTimer);
      spec.end?.removeEventListener('abort', endIt);
      if (reportTimer !== null) clearTimeout(reportTimer);
      const finish = (): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({
          exitCode,
          text: merged.text(),
          stdout: out.text(),
          boundReached,
          startError,
          ms: Date.now() - t0,
        });
      };
      if (spec.output.kind === 'pipes' && startError === null) setTimeout(finish, PIPE_GRACE_MS);
      else finish();
    };
    // The one way a program is ended: through its handle, at the bound or on
    // the caller's request, once.
    function endIt(): void {
      if (settled || ended) return;
      ended = true;
      child.kill();
      // A program that does not even report its exit is not waited on forever.
      reportTimer = setTimeout(() => settle(null, null), KILL_REPORT_MS);
    }
    const boundTimer = setTimeout(() => {
      boundReached = true;
      endIt();
    }, spec.boundMs);
    child.once('error', (err) => settle(null, err));
    child.once('exit', (code) => settle(ended ? null : code, null));
    if (spec.end?.aborted === true) endIt();
    else spec.end?.addEventListener('abort', endIt, { once: true });
  });
}

// ── The folder of the binaries ───────────────────────────────────────────────

/**
 * True when the process runs as root (POSIX uid 0). Postgres refuses to. A
 * pure reading of the system and the uid, this process's by default. There
 * is no database dimension: `up` always runs the embedded database
 * (`buildPgUrl`, 127.0.0.1; `DATABASE_URL` is never read by the CLI,
 * only handed to its children), so root and `up` never go together.
 */
export function runsAsRoot(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = typeof process.getuid === 'function' ? process.getuid() : undefined,
): boolean {
  return platform !== 'win32' && uid === 0;
}

/**
 * Refuse root before anything is written (#1277). Postgres's programs refuse
 * root themselves; the package used to create a system account for the server
 * instead (`createPostgresUser`), which Nodal no longer does.
 *
 * Called once, first thing in `runUp` (commands/up.ts), the one start of
 * the database: before the probe of the binaries (which may link their
 * libraries), the start lock and the instance's home. Called inside
 * `startEmbeddedPostgres` it came after `up` had created the home, a
 * config and an empty `pg-data` owned by root (run 50441454713).
 */
export function refuseRoot(isRoot: () => boolean = runsAsRoot): void {
  if (!isRoot()) return;
  throw new Error(
    'EMBEDDED_POSTGRES_ROOT_REFUSED: nodal-agents was started as root, and its database cannot ' +
      'run as root: Postgres refuses to. Nothing was created. Run nodal-agents from an ordinary ' +
      'account.',
  );
}

/** The value of COMSPEC in an environment, whatever its case, or `cmd.exe`. */
function comspecOf(env: NodeJS.ProcessEnv): string {
  return Object.entries(env).find(([k]) => k.toUpperCase() === 'COMSPEC')?.[1] ?? 'cmd.exe';
}

/** The server's path in the folder of the binaries, as Postgres spells it on `platform`. */
export function canonicalBinPath(
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? `${bin.replace(/\\/g, '/').replace(/\/+$/, '')}/postgres.exe`
    : `${bin.replace(/\/+$/, '')}/postgres`;
}

/**
 * The line put to the Windows shell: the one `pgwin32_popen` builds around the
 * postmaster's `"<path>" -V` (an outer pair of quotes around the command), the
 * program being this very node, which prints the argument it receives.
 */
export function shellQuestionLine(nodePath: string, bin: string): string {
  return `""${nodePath}" -p process.argv[1] "${canonicalBinPath(bin, 'win32')}""`;
}

/**
 * The line put to a POSIX shell: the server's path inside double quotes, as
 * initdb writes it, given to the shell's own `printf`, which prints it as the
 * shell read it.
 */
export function posixShellQuestionLine(bin: string): string {
  return `printf '%s\\n' "${canonicalBinPath(bin, 'linux')}"`;
}

/**
 * Whether `text`, handed to the shell of `platform` inside the line the
 * question (and Postgres) composes, holds a form that shell would not leave as
 * it is. Such a text is never handed to the shell; for every other one, the
 * shell is asked. One rule for every system and for the whole line: the
 * folder of the binaries, and the path of the program the line runs.
 *   · POSIX, inside double quotes, line continuations removed first as the
 *     shell does: a backquote, `$(` (`$((…))` included),
 *     `${`, `$[` and `"`. Every POSIX shell rewrites all of them but `$[`, so
 *     the question would refuse them anyway. `$[` is bash's: dash and ash leave
 *     it as it is, and a folder whose path holds it is refused at a creation
 *     on every POSIX system, even where the shell would leave it.
 *   · Windows, `cmd /c`: a `%NAME%` whose NAME is defined in `env`, any case,
 *     looked for between every two consecutive `%` (cmd resumes at the second
 *     `%` when the first name is not defined). cmd always rewrites it.
 * The exception to "the question would refuse it anyway": a variable whose
 * value repeats its own reference (`X='%X%'`, `X='${X}'`).
 */
export function shellWouldRunFrom(
  text: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  if (platform !== 'win32') {
    // The forms are looked for in the text as the shell first reads it, line
    // continuations (a backslash before a newline) removed. Removing one that
    // follows an escaped backslash too can only refuse one name more, never
    // let one through.
    const read = text.replace(/\\\n/g, '');
    return /`|\$\(|\$\{|\$\[|"/.test(read);
  }
  const defined = new Set(
    Object.entries(env)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k.toUpperCase()),
  );
  const parts = text.split('%');
  // parts[i] lies between the i-th and the (i+1)-th `%`: every pair of
  // consecutive `%` is looked at, whichever way cmd pairs them.
  return parts.slice(1, -1).some((name) => defined.has(name.toUpperCase()));
}

export interface ShellQuestionDeps {
  spawner?: Spawner;
  nodePath?: string;
}

/** The program, its arguments and the expected answer of the question on `platform`. */
function shellQuestion(
  platform: NodeJS.Platform,
  bin: string,
  env: NodeJS.ProcessEnv,
  nodePath: string,
): {
  shell: string;
  args: string[];
  verbatim: boolean;
  asked: string;
  /**
   * The program the line runs, when it is not the shell's own: a failure to
   * reach it says nothing about the folder. Null when the folder is the only
   * part of the line that varies: then a line the shell cannot run is a name
   * it cannot read as written.
   */
  program: string | null;
} {
  if (platform === 'win32') {
    return {
      shell: comspecOf(env),
      args: ['/c', shellQuestionLine(nodePath, bin)],
      verbatim: true,
      asked: canonicalBinPath(bin, 'win32'),
      program: nodePath,
    };
  }
  return {
    shell: '/bin/sh',
    args: ['-c', posixShellQuestionLine(bin)],
    verbatim: false,
    asked: canonicalBinPath(bin, platform),
    program: null,
  };
}

/** The folder of the binaries is one the system shell would rewrite. */
function folderRewritten(bin: string): Error {
  return new Error(
    `EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in ${bin}, and the system shell ` +
      "would rewrite that folder's name; Postgres hands it to that shell " +
      (process.platform === 'win32' ? 'at every start. ' : 'when it creates the database. ') +
      'Install nodal-agents in a folder whose name the shell leaves as it is.',
  );
}

/**
 * Refuse a folder of the binaries the system shell would rewrite. One rule on
 * every system: a name the shell would not leave as it is (`shellWouldRunFrom`)
 * is refused without being handed to it; the shell is asked about every other
 * name (`askTheShell`).
 */
export async function refuseFolderTheShellRewrites(
  bin: string,
  env: NodeJS.ProcessEnv,
  deps: ShellQuestionDeps = {},
): Promise<void> {
  if (shellWouldRunFrom(bin, process.platform, env)) throw folderRewritten(bin);
  await askTheShell(bin, env, deps);
}

/**
 * Ask the system shell how it reads the folder of the binaries, the way
 * Postgres hands it over, with `env` exactly: on Windows `<COMSPEC> /c` and
 * the `_popen` line, elsewhere `/bin/sh -c` and the path inside double quotes.
 * Throws when the shell gives the path back otherwise, and when it cannot be
 * asked (no fallback). The folder's name is not checked first: that is
 * `refuseFolderTheShellRewrites`, the one caller outside the tests. The rest of
 * the line, the path of the program the Windows line runs, is: one the shell
 * would rewrite is not handed to it, and the shell is said not to be asked.
 */
export async function askTheShell(
  bin: string,
  env: NodeJS.ProcessEnv,
  deps: ShellQuestionDeps = {},
): Promise<void> {
  const q = shellQuestion(process.platform, bin, env, deps.nodePath ?? process.execPath);
  const cannotAsk = (why: string): Error =>
    new Error(
      `EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell (${q.shell}) how it reads ` +
        `the folder ${bin}: ${why}`,
    );
  if (q.program !== null && shellWouldRunFrom(q.program, process.platform, env)) {
    throw cannotAsk(`the path of the program it would run, ${q.program}, is one it would rewrite`);
  }
  const r = await launch(
    {
      file: q.shell,
      args: q.args,
      cwd: bin,
      env,
      output: { kind: 'pipes' },
      boundMs: SHELL_QUESTION_TIMEOUT_MS,
      verbatimArguments: q.verbatim,
    },
    deps.spawner,
  );
  if (r.startError !== null) throw cannotAsk(`it could not be started (${r.startError.message})`);
  if (r.boundReached) {
    throw cannotAsk(`no answer within ${SHELL_QUESTION_TIMEOUT_MS / 1000} s`);
  }
  if (r.exitCode !== 0 && q.program !== null) {
    throw cannotAsk(
      `the program it was given to run, ${q.program}, could not be reached through it ` +
        `(exit ${String(r.exitCode)}): ${r.text.trim()}`,
    );
  }
  const returned = r.stdout.replace(/\r?\n$/, '');
  if (r.exitCode !== 0 || returned !== q.asked) throw folderRewritten(bin);
}

/**
 * The refusal of the folder of the binaries, at the creation and at a start.
 * First, on every system, a folder programs cannot be launched from
 * (`programFolderProblem`, @nodal-agents/shared/program-folder: on Windows a
 * `;` in the path). Then the shell is asked, whenever the launch hands it the
 * folder: on Windows at both moments, elsewhere at the creation (see the
 * header).
 */
export async function refuseBinaryFolder(
  bin: string,
  env: NodeJS.ProcessEnv,
  moment: 'create' | 'start',
  deps: ShellQuestionDeps = {},
): Promise<void> {
  const problem = programFolderProblem(bin);
  if (problem !== null) {
    throw new Error(
      `EMBEDDED_POSTGRES_FOLDER_UNLOADABLE: Postgres is installed in ${bin}, and ${problem.reason}. ` +
        (moment === 'create' ? 'Nothing was created. ' : 'The database was not started. ') +
        `Install nodal-agents in ${problem.instead}.`,
    );
  }
  if (process.platform === 'win32' || moment === 'create') {
    await refuseFolderTheShellRewrites(bin, env, deps);
  }
}

// ── initdb ───────────────────────────────────────────────────────────────────

export interface InitClusterSpec {
  bins: ClusterBinaries;
  /** Where initdb creates the cluster. */
  dataDir: string;
  user: string;
  password: string;
  env: NodeJS.ProcessEnv;
  /** A stop asked while initdb runs: initdb is ended through its handle. */
  end?: AbortSignal;
  spawner?: Spawner;
}

/**
 * The start was asked to stop: a stop signal reached `up` while the database
 * was being created or started.
 */
export function startStoppedError(what: string): Error {
  return new Error(`EMBEDDED_POSTGRES_START_STOPPED: a stop was asked while ${what}`);
}

/**
 * Create a cluster with initdb. The password reaches initdb in a file of its
 * own (`--pwfile`), in a folder of its own (`mkdtemp`), removed in every case.
 * On POSIX that folder is readable by this account only (`mkdtemp` creates it
 * 0700). On Windows it inherits the access list of the temporary folder, and
 * nothing here checks that list: who else can read it there is not decided by
 * this code (the primitive that would is #1217's). UTF-8 and the C locale, whatever the host's: the Windows default
 * (WIN1252) cannot hold what the seed writes.
 */
export async function initCluster(spec: InitClusterSpec): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'nodal-initdb-'));
  const pwfile = join(folder, 'pw');
  try {
    writeFileSync(pwfile, `${spec.password}\n`, { mode: 0o600 });
    const r = await launch(
      {
        file: spec.bins.initdb,
        args: [
          '--auth=password',
          `--username=${spec.user}`,
          `--pwfile=${pwfile}`,
          '--encoding=UTF8',
          '--locale=C',
        ],
        cwd: spec.bins.bin,
        // The folder it creates reaches initdb as PGDATA, like every launch.
        env: { ...spec.env, PGDATA: spec.dataDir },
        output: { kind: 'pipes' },
        boundMs: INITDB_BOUND_MS,
        ...(spec.end !== undefined ? { end: spec.end } : {}),
      },
      spec.spawner,
    );
    if (spec.end?.aborted === true) {
      throw startStoppedError('the database was being created; initdb was ended');
    }
    if (r.startError !== null || r.boundReached || r.exitCode !== 0) {
      const how =
        r.startError !== null
          ? `could not be started (${r.startError.message})`
          : r.boundReached
            ? `did not finish within ${INITDB_BOUND_MS / 1000} s`
            : `exited ${String(r.exitCode)}`;
      throw new Error(
        `EMBEDDED_POSTGRES_INITDB_FAILED: initdb ${how}` +
          (r.text.trim() !== '' ? `:\n${boundFailureText([r.text], spec.bins.initdb)}` : ''),
      );
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// ── pg_ctl start ─────────────────────────────────────────────────────────────

/** The sizes of the files of the log folder, before a start. */
export type LogPositions = ReadonlyMap<string, number>;

export function readLogPositions(logDirectory: string): LogPositions {
  const sizes = new Map<string, number>();
  let names: string[];
  try {
    names = readdirSync(logDirectory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return sizes;
    throw err;
  }
  for (const name of names) {
    try {
      const s = statSync(join(logDirectory, name));
      if (s.isFile()) sizes.set(name, s.size);
    } catch {
      /* a file that went away between the listing and the stat has no position */
    }
  }
  return sizes;
}

/**
 * What a file holds past `from`, the last READ_BOUND_BYTES of it. A file
 * shorter than `from` was emptied since (the collector's rotation empties a
 * day's name): it is read from its start.
 */
export function readSince(file: string, from: number): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = statSync(file).size;
    const start = Math.max(size < from ? 0 : from, size - READ_BOUND_BYTES);
    const buf = Buffer.alloc(Math.max(0, size - start));
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * What a start wrote, in order: the start log first, then the collector's
 * files, each from its position before the start (a file born since is read
 * from 0).
 */
export function startTextSince(logDirectory: string, before: LogPositions): string[] {
  const names = readLogPositions(logDirectory);
  const ordered = [...names.keys()].sort((a, b) =>
    a === START_LOG_NAME ? -1 : b === START_LOG_NAME ? 1 : a.localeCompare(b),
  );
  return ordered
    .map((name) => readSince(join(logDirectory, name), before.get(name) ?? 0))
    .filter((t) => t.trim() !== '');
}

/**
 * The texts end to end, in their order, bounded to
 * START_FAILURE_TEXT_MAX_BYTES with the END kept. A cut is made at the start
 * of a line, and said, with where to read the whole.
 */
export function boundFailureText(texts: readonly string[], wholeIn: string): string {
  const all = texts.map((t) => (t.endsWith('\n') ? t : `${t}\n`)).join('');
  const bytes = Buffer.from(all, 'utf8');
  if (bytes.length <= START_FAILURE_TEXT_MAX_BYTES) return all.replace(/\r?\n$/, '');
  const notice = `(the beginning is cut; the whole is in ${wholeIn})\n`;
  const room = START_FAILURE_TEXT_MAX_BYTES - Buffer.byteLength(notice, 'utf8');
  const end = bytes.subarray(bytes.length - room);
  const firstLine = end.indexOf(0x0a);
  const kept = firstLine >= 0 ? end.subarray(firstLine + 1) : end;
  return (notice + kept.toString('utf8')).replace(/\r?\n$/, '');
}

export class ClusterStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterStartError';
  }
}

export interface StartClusterSpec {
  bins: ClusterBinaries;
  dataDir: string;
  port: number;
  /** The cluster's log folder: the start log and the collector's files. */
  logDirectory: string;
  env: NodeJS.ProcessEnv;
  /**
   * When it fires, pg_ctl is ended through its handle. The server it launched
   * is not: `startEmbeddedPostgres` stops it, by the one stop.
   */
  end?: AbortSignal;
  spawner?: Spawner;
}

/**
 * Start the cluster with `pg_ctl start -w`, in the form of this system (see
 * the header), and return once pg_ctl says the server is ready. When it says
 * otherwise, the text is what THIS start wrote, captured now, before anything
 * else touches the server: pg_ctl's own words, the start log and the
 * collector's files, each from its position before the start, bounded.
 */
export async function startCluster(spec: StartClusterSpec): Promise<void> {
  const before = readLogPositions(spec.logDirectory);
  const startLog = join(spec.logDirectory, START_LOG_NAME);
  const common = ['-o', `-p ${spec.port}`, '-w', '-t', String(PG_CTL_START_TIMEOUT_S)];
  // pg_ctl answers first: its own bound is the `-t` above.
  const boundMs = (PG_CTL_START_TIMEOUT_S + 30) * 1000;
  const end = spec.end !== undefined ? { end: spec.end } : {};
  let r: LaunchOutcome;
  if (process.platform === 'win32') {
    r = await launch(
      {
        file: spec.bins.pgCtl,
        args: ['start', '-l', START_LOG_NAME, ...common],
        cwd: spec.logDirectory,
        env: spec.env,
        output: { kind: 'pipes' },
        boundMs,
        ...end,
      },
      spec.spawner,
    );
  } else {
    const fd = openSync(startLog, 'a');
    try {
      r = await launch(
        {
          file: spec.bins.pgCtl,
          args: ['start', '-p', './postgres', ...common],
          cwd: spec.bins.bin,
          env: spec.env,
          output: { kind: 'file', fd },
          boundMs,
          ...end,
        },
        spec.spawner,
      );
    } finally {
      closeSync(fd);
    }
  }
  if (r.startError === null && !r.boundReached && r.exitCode === 0) return;
  if (spec.end?.aborted === true) {
    throw startStoppedError("the database was starting; pg_ctl was ended at the stop's deadline");
  }
  const how =
    r.startError !== null
      ? `pg_ctl could not be started (${r.startError.message})`
      : r.boundReached
        ? `pg_ctl did not return within ${boundMs / 1000} s`
        : `pg_ctl could not start the database (exit ${String(r.exitCode)})`;
  const texts = [r.text, ...startTextSince(spec.logDirectory, before)].filter(
    (t) => t.trim() !== '',
  );
  throw new ClusterStartError(
    texts.length > 0 ? `${how}:\n${boundFailureText(texts, spec.logDirectory)}` : how,
  );
}

// ── pg_ctl stop ──────────────────────────────────────────────────────────────

/**
 * Nodal's bound on `pg_ctl stop -W`, which only sends the request and
 * returns. Not the caller's budget: the request goes out whatever is left of
 * that budget, a budget of zero included, and the budget bounds only the wait
 * for the postmaster's exit (`stopCluster`).
 */
export const PG_CTL_STOP_REQUEST_BOUND_MS = 15_000;

/**
 * One `pg_ctl stop -m fast -W` against the cluster named by `env.PGDATA`: the
 * fast-shutdown request sent to the postmaster, without waiting for its exit.
 * The caller (`stopCluster`) decides whether it is asked at all, and waits for
 * the exit itself, by reading the state again.
 */
export async function runPgCtlStop(
  bins: ClusterBinaries,
  env: NodeJS.ProcessEnv,
  spawner?: Spawner,
): Promise<LaunchOutcome> {
  return launch(
    {
      file: bins.pgCtl,
      args: ['stop', '-m', 'fast', '-W'],
      cwd: bins.bin,
      env,
      output: { kind: 'pipes' },
      boundMs: PG_CTL_STOP_REQUEST_BOUND_MS,
    },
    spawner,
  );
}
