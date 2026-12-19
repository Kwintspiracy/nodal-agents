// outliving.ts — the ONE way Nodal starts a program that must outlive the
// command that started it: the runner and the web of `up --detach`, and the
// foreground `up` that `update` restarts (#1274).
//
// ## Windows: a hidden cmd.exe, never `detached`
//
// libuv gives a `detached` child DETACHED_PROCESS: it has no console at all,
// and every console program it starts later gets a NEW console, with a window
// on the desktop. Here the launcher starts `cmd.exe` hidden and NOT detached,
// with no stdio entry an inherited descriptor: libuv then adds
// CREATE_NO_WINDOW, so cmd gets a console of its own with no window
// (`src/win/process.c`, UV_PROCESS_WINDOWS_HIDE, the same rule as
// `postgres-launch.ts`). cmd starts the program, which shares that hidden
// console, and so does everything the program starts.
//
// cmd is in libuv's job object, which ends it when the launcher exits. The
// program is not: libuv's job allows silent breakaway, so what cmd starts is
// outside it. The program lives on, still attached to the hidden console.
//
// The cmd line is a constant: it names environment variables, never a value.
// cmd expands `%NAME%` once and does not read the result again for `%`, and
// inside double quotes `&`, `^`, `(`, `)` and `!` (with `/v:off`) are plain
// characters. What cannot be passed that way is refused before anything
// starts: a double quote or a line break (they end the quoting) and a value
// ending in a backslash (the program's own argument reader would take `\"` as a
// quote). The line depends on the NUMBER of arguments only.
//
// cmd.exe is found the way Node finds it for `shell: true`: ComSpec in the
// child's environment, else `cmd.exe` (#1287 is the full path).
//
// ## Elsewhere: `detached`, a process group of its own
//
// The program leads its own process group, so a signal sent to the terminal's
// group does not reach it, and its output goes to its log through a descriptor
// it owns (a pipe read by the launcher would break when the launcher exits).

import { openSync } from 'node:fs';
import { execa, type Options, type ResultPromise } from 'execa';

/** The environment variables the Windows line reads. */
export const OUTLIVING_FILE_ENV = 'NODAL_OUTLIVING_FILE';
export const OUTLIVING_ARG_ENV_PREFIX = 'NODAL_OUTLIVING_ARG_';
export const OUTLIVING_LOG_ENV = 'NODAL_OUTLIVING_LOG';

export interface OutlivingStart {
  /** The program: an executable, or a `.cmd` launcher on Windows. */
  file: string;
  args: readonly string[];
  cwd: string;
  /** The program's WHOLE environment: nothing from the launcher is added under it. */
  env: Readonly<Record<string, string | undefined>>;
  /** Where its output and errors go, appended. */
  logFile: string;
}

/** What `startOutliving` hands to execa, built without starting anything. */
export interface OutlivingSpawn {
  file: string;
  args: string[];
  options: Options;
}

/**
 * The cmd.exe line for a program given `argCount` arguments: names only, the
 * values are in the environment (`outlivingEnv`).
 */
export function windowsOutlivingLine(argCount: number): string {
  const names = [OUTLIVING_FILE_ENV];
  for (let i = 1; i <= argCount; i++) names.push(`${OUTLIVING_ARG_ENV_PREFIX}${i}`);
  const command = names.map((n) => `"%${n}%"`).join(' ');
  return `"${command} >> "%${OUTLIVING_LOG_ENV}%" 2>&1"`;
}

/** Refuses, before anything starts, a value cmd's quoting cannot carry as it is. */
function assertPassable(what: string, value: string): void {
  const reason =
    value === ''
      ? 'it is empty'
      : /["\r\n\0]/.test(value)
        ? 'it holds a double quote or a line break'
        : value.endsWith('\\')
          ? 'it ends in a backslash'
          : null;
  if (reason !== null) {
    throw new Error(
      `OUTLIVING_VALUE_NOT_PASSABLE: ${what} ${JSON.stringify(value.slice(0, 200))} cannot be ` +
        `passed through cmd.exe as it is: ${reason}.`,
    );
  }
}

/** The values the Windows line names, added to the program's environment as they are. */
export function outlivingEnv(start: OutlivingStart): Record<string, string> {
  assertPassable('the program', start.file);
  start.args.forEach((a, i) => assertPassable(`argument ${i + 1}`, a));
  assertPassable('the log file', start.logFile);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(start.env)) if (v !== undefined) env[k] = v;
  env[OUTLIVING_FILE_ENV] = start.file;
  start.args.forEach((a, i) => (env[`${OUTLIVING_ARG_ENV_PREFIX}${i + 1}`] = a));
  env[OUTLIVING_LOG_ENV] = start.logFile;
  return env;
}

function comspecOf(env: Readonly<Record<string, string | undefined>>): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'COMSPEC');
  return (key && env[key]) || 'cmd.exe';
}

/**
 * The spawn `startOutliving` makes on `platform`. `openLog` opens the log for
 * appending (POSIX only: on Windows cmd opens it).
 */
export function outlivingSpawn(
  start: OutlivingStart,
  platform: NodeJS.Platform = process.platform,
  openLog: (path: string) => number = (path) => openSync(path, 'a'),
): OutlivingSpawn {
  if (platform === 'win32') {
    return {
      file: comspecOf(start.env),
      args: ['/d', '/v:off', '/s', '/c', windowsOutlivingLine(start.args.length)],
      options: {
        cwd: start.cwd,
        env: outlivingEnv(start),
        extendEnv: false,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        reject: false,
      },
    };
  }
  const fd = openLog(start.logFile);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(start.env)) if (v !== undefined) env[k] = v;
  return {
    file: start.file,
    args: [...start.args],
    options: {
      cwd: start.cwd,
      env,
      extendEnv: false,
      // Raw descriptors: execa's types admit only the string forms, but the
      // value goes to child_process.spawn as it is.
      stdio: ['ignore', fd, fd] as unknown as Options['stdio'],
      detached: true,
      reject: false,
    },
  };
}

/**
 * Starts `start` so that it outlives this process. The handle returned is
 * cmd.exe's on Windows (it ends with the program, with the program's exit
 * code, or with this process) and the program's own elsewhere. Launching only:
 * a caller that records pids reads them itself (`up`, `outlivingServicePids`).
 */
export function startOutliving(start: OutlivingStart): ResultPromise {
  const spawn = outlivingSpawn(start);
  const child = execa(spawn.file, spawn.args, spawn.options);
  child.unref();
  return child;
}
