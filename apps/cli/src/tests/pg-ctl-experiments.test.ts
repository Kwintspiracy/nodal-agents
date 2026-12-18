// pg-ctl-experiments.test.ts — EXPERIMENTS, not product code (#1263, #1260).
//
// Before the embedded Postgres starts through `pg_ctl` for every start, what
// that changes is measured on each system the CI has, against what happens
// today:
//
//   · a: which folders `pg_ctl` carries. It writes the postgres path, the data
//     directory and the log IN CLEAR into a command line of its own (`cmd /C`
//     on Windows, `/bin/sh -c` elsewhere: pg_ctl.c start_postmaster), so a
//     data folder and an installation folder holding characters those shells
//     read are started, connected to and stopped;
//   · b: Linux run as root: what the package does today, what `pg_ctl` does,
//     and `pg_ctl` run under the account the package creates;
//   · c: the foreground, today and through `pg_ctl`: Ctrl+C, the terminal
//     closed, the launcher killed outright; what is left, and whether the next
//     stop or start takes it back;
//   · d: the early failures (a port taken, a wrong setting, a folder of another
//     version): what the person reads, and how long it takes.
//
// Runs only where a job declares it (`NODAL_PG_PROBE=1`), never on a developer
// machine: it starts real clusters, opens consoles and kills its launchers.

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { pickFreePort } from '@nodal-agents/test-kit';
import {
  importEmbeddedPostgres,
  importEmbeddedPostgresBinaries,
} from '../lib/embedded-postgres-module.ts';
import { applyPostgresLoggingConfig, toPosixPath } from '../lib/pg-logging.ts';
import { startEmbeddedPostgres, stopOrphanPostgres } from '../lib/postgres.ts';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';
import { consolesUnder, read } from './console-probe.ts';

const PG_PROBE = process.env['NODAL_PG_PROBE'] === '1';
// The experiments to run, when a job names some (`NODAL_PG_PROBE_ONLY=a3,d`):
// the ones already measured are not run again for nothing.
const ONLY = (process.env['NODAL_PG_PROBE_ONLY'] ?? '').split(',').filter((x) => x !== '');
const want = (id: string): boolean => PG_PROBE && (ONLY.length === 0 || ONLY.includes(id));
const WIN = process.platform === 'win32';
const ROOT = !WIN && typeof process.getuid === 'function' && process.getuid() === 0;
const cliDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixture = fileURLToPath(
  new URL('./fixtures/pg-foreground-launcher.fixture.ts', import.meta.url),
);
const PASSWORD = 'probe-password-0123456789';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (what: string): void => console.log(`[pg probe] ${process.platform} ${what}`);

const dirs: string[] = [];
const clusters: Array<{ pgCtl: string; data: string; uid?: number; gid?: number }> = [];

afterEach(async () => {
  // A cluster an experiment left running is stopped by its data directory,
  // never by a process number.
  for (const c of clusters.splice(0)) {
    if (existsSync(join(c.data, 'postmaster.pid'))) {
      await execa(c.pgCtl, ['stop', '-D', c.data, '-m', 'immediate', '-w', '-t', '30'], {
        reject: false,
        ...(c.uid !== undefined ? { uid: c.uid, gid: c.gid } : {}),
      });
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'nodal-pgctl-probe-'));
  dirs.push(d);
  return d;
}

interface Bins {
  postgres: string;
  initdb: string;
  pgCtl: string;
}

async function binaries(): Promise<Bins> {
  const b = await importEmbeddedPostgresBinaries();
  const { postgres, initdb, pg_ctl: pgCtl } = b ?? {};
  if (typeof postgres !== 'string' || typeof initdb !== 'string' || typeof pgCtl !== 'string') {
    throw new Error(`the embedded Postgres binaries are not all there: ${JSON.stringify(b)}`);
  }
  return { postgres, initdb, pgCtl };
}

/** A real cluster in `data`, made by an initdb, trust authentication. Returns the failure, or null. */
async function initCluster(initdb: string, data: string): Promise<string | null> {
  const r = await execa(
    initdb,
    ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
    { reject: false, timeout: 180_000 },
  );
  return r.exitCode === 0
    ? null
    : `initdb exit ${String(r.exitCode)}: ${String(r.stderr).slice(-1500)}`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0); // kill-by-pid: signal 0 only asks whether the pid exists
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tail(file: string, n = 1500): string {
  return existsSync(file) ? readFileSync(file, 'utf8').slice(-n) : '(no file)';
}

/** Everything the cluster's own log folder holds, last characters. */
function logFolder(dir: string, n = 1500): string {
  if (!existsSync(dir)) return '(no folder)';
  return readdirSync(dir)
    .map((f) => `${f}: ${tail(join(dir, f), n)}`)
    .join(' | ');
}

/** The same folder, whichever separators and case Postgres reports it with. */
function samePath(reported: string, expected: string): boolean {
  const norm = (p: string) => (WIN ? p.replace(/\\/g, '/').toLowerCase() : p);
  return norm(reported) === norm(expected);
}

async function connectAndRead(data: string, port: number, password: string): Promise<string> {
  const EmbeddedPostgres = await importEmbeddedPostgres();
  const client = new EmbeddedPostgres({
    databaseDir: data,
    user: 'postgres',
    password,
    port,
    persistent: true,
    onLog: () => {},
    onError: () => {},
  }).getPgClient('postgres', '127.0.0.1');
  try {
    await client.connect();
    const r = await client.query<{ d: string }>("select current_setting('data_directory') as d");
    return String(r.rows[0]?.d);
  } catch (err) {
    return `failed: ${(err as Error).message}`;
  } finally {
    await client.end().catch(() => {});
  }
}

// ── a ──────────────────────────────────────────────────────────────────────

const FOLDERS: Array<[string, string]> = WIN
  ? [
      ['space', 'a b'],
      ['ampersand', 'a&b'],
      ['parentheses', 'a(b)'],
      ['non-ASCII inside the ANSI code page', 'aéb'],
      ['non-ASCII outside the ANSI code page', 'a字b'],
      ['a defined %NAME%', 'a%PATH%b'],
      ['an undefined %NAME%', 'a%NODAL_PROBE_UNDEFINED%b'],
      ['exclamation', 'a!PATH!b'],
      ['caret', 'a^b'],
    ]
  : [
      ['space, &, parentheses, non-ASCII', 'a b&c(d) é字'],
      ['dollar', 'a$HOME b'],
      ['backtick', 'a`id`b'],
      ['double quote', 'a"b'],
      ['backslash', 'a\\b'],
      ['single quote', "a'b"],
    ];

describe.runIf(want('a') && !ROOT)(
  'EXPERIMENT a: which folders pg_ctl carries through its own command line @cap:installer-et-demarrer/moteur',
  () => {
    it('a data folder, then an installation folder, holding characters the shell reads', async () => {
      const b = await binaries();
      const nativeDir = dirname(dirname(b.pgCtl));
      const exe = WIN ? '.exe' : '';
      const results: string[] = [];
      for (const [name, folder] of FOLDERS) {
        for (const placement of ['data folder', 'installation folder'] as const) {
          const base = scratch();
          const odd = join(base, `q ${folder}`);
          mkdirSync(odd, { recursive: true });
          let bins: Bins = b;
          if (placement === 'installation folder') {
            cpSync(nativeDir, join(odd, 'pg'), { recursive: true });
            const bin = join(odd, 'pg', 'bin');
            bins = {
              postgres: join(bin, `postgres${exe}`),
              initdb: join(bin, `initdb${exe}`),
              pgCtl: join(bin, `pg_ctl${exe}`),
            };
          }
          const data = placement === 'data folder' ? join(odd, 'data') : join(base, 'data');
          const log = join(dirname(data), 'postgres.log');
          const failed = await initCluster(bins.initdb, data);
          if (failed !== null) {
            const line = `a, ${name}, ${placement}: ${failed}`;
            results.push(line);
            say(line);
            continue;
          }
          clusters.push({ pgCtl: bins.pgCtl, data });
          const port = await pickFreePort();
          const start = await execa(
            bins.pgCtl,
            ['start', '-D', data, '-o', `-p ${port}`, '-l', log, '-w', '-t', '60'],
            { reject: false, timeout: 120_000, stdio: 'ignore' },
          );
          const read = start.exitCode === 0 ? await connectAndRead(data, port, 'trust') : 'no';
          const stop = await execa(
            bins.pgCtl,
            ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'],
            { reject: false },
          );
          const line =
            `a, ${name}, ${placement}: start ${String(start.exitCode)}, stop ${String(stop.exitCode)}, ` +
            `carried ${String(samePath(read, data))}, data_directory ${JSON.stringify(read)}, ` +
            `expected ${JSON.stringify(data)}; log ${JSON.stringify(tail(log, 600))}`;
          results.push(line);
          say(line);
        }
      }
      // A measurement: each outcome is in the log above, one line per case.
      expect(results).toHaveLength(FOLDERS.length * 2);
    }, 900_000);
  },
);

// ── bs ─────────────────────────────────────────────────────────────────────
//
// The backslash, inside double quotes, keeps its meaning only before `$`, the
// backquote, `"`, `\` and a newline (POSIX, Shell Command Language,
// "Double-Quotes"). initdb finds postgres through `popen("\"<path>\" -V")`,
// i.e. `sh -c`: an installation folder whose name holds a backslash before
// another backslash, or before a newline, is measured here at creation, next to
// a backslash before an ordinary letter, which "a" measured as working.

const BACKSLASH_FOLDERS: Array<[string, string]> = [
  ['a backslash before a letter', 'a\\b'],
  ['a backslash before a backslash', 'a\\\\b'],
  ['a backslash before a newline', 'a\\\nb'],
];

describe.runIf(want('bs') && !WIN && !ROOT)(
  'EXPERIMENT bs: an installation folder holding a backslash, at creation @cap:installer-et-demarrer/moteur',
  () => {
    it('initdb, then a start, from an installation copied into each folder', async () => {
      const b = await binaries();
      const nativeDir = dirname(dirname(b.pgCtl));
      const results: string[] = [];
      for (const [name, folder] of BACKSLASH_FOLDERS) {
        const base = scratch();
        const odd = join(base, `q ${folder}`);
        mkdirSync(odd, { recursive: true });
        cpSync(nativeDir, join(odd, 'pg'), { recursive: true });
        const bin = join(odd, 'pg', 'bin');
        const data = join(base, 'data');
        const log = join(base, 'postgres.log');
        const failed = await initCluster(join(bin, 'initdb'), data);
        let line: string;
        if (failed !== null) {
          line = `bs, ${name}: initdb FAILS (${failed}); data folder created ${String(existsSync(data))}`;
        } else {
          clusters.push({ pgCtl: join(bin, 'pg_ctl'), data });
          const port = await pickFreePort();
          const start = await execa(
            join(bin, 'pg_ctl'),
            ['start', '-D', data, '-o', `-p ${port}`, '-l', log, '-w', '-t', '60'],
            { reject: false, timeout: 120_000, stdio: 'ignore' },
          );
          const read = start.exitCode === 0 ? await connectAndRead(data, port, 'trust') : 'no';
          const stop = await execa(
            join(bin, 'pg_ctl'),
            ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'],
            { reject: false },
          );
          line =
            `bs, ${name}: initdb WORKS; start ${String(start.exitCode)}, stop ${String(stop.exitCode)}, ` +
            `server answered from its data folder ${String(samePath(read, data))}`;
        }
        results.push(neutral(line, folder));
        say(neutral(line, folder));
      }
      expect(results).toHaveLength(BACKSLASH_FOLDERS.length);
    }, 600_000);
  },
);

// ── a2 ─────────────────────────────────────────────────────────────────────
//
// The form that puts nothing of the person on the shell line: the data folder
// reaches pg_ctl through PGDATA, without -D (pg_ctl.c, `case 'D'`: -D only
// sets PGDATA and repeats itself on the line "for clearer postmaster 'ps'
// display"; do_start leaves `pgdata_opt` empty without it), the log is a
// constant RELATIVE name in the folder given to spawn as `cwd`, and `-o`
// carries only the port. A folder name that the shell would run must create no
// witness: the result is looked for, not the line.

const WITNESS = 'nodal-witness';

const SHELL_FOLDERS: Array<[string, string]> = WIN
  ? [
      ['space', 'a b'],
      ['ampersand', 'a&b'],
      ['parentheses', 'a(b)'],
      ['non-ASCII inside the ANSI code page', 'aéb'],
      ['non-ASCII outside the ANSI code page', 'a字b'],
      ['a defined %NAME%', 'a%PATH%b'],
      ['an undefined %NAME%', 'a%NODAL_PROBE_UNDEFINED%b'],
      ['exclamation', 'a!PATH!b'],
      ['caret', 'a^b'],
      ['a name the shell would interpret (1)', `a&mkdir ${WITNESS}&b`],
    ]
  : [
      ['space, &, parentheses, non-ASCII', 'a b&c(d) é字'],
      ['dollar', 'a$HOME b'],
      ['double quote', 'a"b'],
      ['backslash', 'a\\b'],
      ['single quote', "a'b"],
      ['a name the shell would interpret (1)', `a$(touch ${WITNESS})b`],
      ['a name the shell would interpret (2)', `a\`touch ${WITNESS}\`b`],
      ['a name the shell would interpret (3)', `a;touch ${WITNESS};b`],
    ];

/**
 * A line for the public log: the folder's own name is replaced by `<folder>`,
 * so a name the shell would interpret is never written out (#1279 wording).
 */
function neutral(line: string, folder: string): string {
  const escaped = JSON.stringify(folder).slice(1, -1);
  return line.split(folder).join('<folder>').split(escaped).join('<folder>');
}

/** Every file or folder named like the witness under `root`, and in the working folder. */
function witnesses(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.name === WITNESS) found.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  if (existsSync(join(process.cwd(), WITNESS))) found.push(join(process.cwd(), WITNESS));
  return found;
}

describe.runIf(want('a2') && !ROOT)(
  'EXPERIMENT a2: pg_ctl with nothing of the person on its shell line @cap:installer-et-demarrer/moteur',
  () => {
    it('the data folder through PGDATA, the log as a constant name in the working folder', async () => {
      const b = await binaries();
      const results: string[] = [];
      for (const [name, folder] of SHELL_FOLDERS) {
        for (const placement of ['data folder', 'log folder'] as const) {
          const base = scratch();
          const odd = join(base, `q ${folder}`);
          const data = placement === 'data folder' ? join(odd, 'data') : join(base, 'data');
          const logs = placement === 'log folder' ? join(odd, 'logs') : join(base, 'logs');
          mkdirSync(logs, { recursive: true });
          const failed = await initCluster(b.initdb, data);
          if (failed !== null) {
            const line = `a2, ${name}, ${placement}: ${failed}; witnesses ${JSON.stringify(witnesses(base))}`;
            results.push(neutral(line, folder));
            say(neutral(line, folder));
            continue;
          }
          clusters.push({ pgCtl: b.pgCtl, data });
          const env = { ...process.env, PGDATA: data };
          const port = await pickFreePort();
          const start = await execa(
            b.pgCtl,
            ['start', '-o', `-p ${port}`, '-l', 'postgres.log', '-w', '-t', '60'],
            { cwd: logs, env, reject: false, timeout: 120_000, stdio: 'ignore' },
          );
          const read = start.exitCode === 0 ? await connectAndRead(data, port, 'trust') : 'no';
          const stop = await execa(b.pgCtl, ['stop', '-m', 'fast', '-w', '-t', '30'], {
            env,
            reject: false,
          });
          const log = join(logs, 'postgres.log');
          const line =
            `a2, ${name}, ${placement}: start ${String(start.exitCode)}, stop ${String(stop.exitCode)}, ` +
            `carried ${String(samePath(read, data))} (${JSON.stringify(read)}), ` +
            `log in the working folder ${String(/ready to accept connections/.test(tail(log, 20_000)))}, ` +
            `witnesses ${JSON.stringify(witnesses(base))}`;
          results.push(neutral(line, folder));
          say(
            neutral(
              start.exitCode === 0 ? line : `${line}; log ${JSON.stringify(tail(log, 600))}`,
              folder,
            ),
          );
        }
      }
      // A measurement, one line per case above.
      expect(results).toHaveLength(SHELL_FOLDERS.length * 2);
    }, 900_000);
  },
);

// ── b ──────────────────────────────────────────────────────────────────────

describe.runIf(want('b') && ROOT)(
  'EXPERIMENT b: Linux run as root, today and through pg_ctl @cap:installer-et-demarrer/moteur',
  () => {
    it('what the package does today, what pg_ctl does, and pg_ctl under the account the package creates', async () => {
      const b = await binaries();
      say(`b: uid ${String(process.getuid?.())}, home ${homedir()}`);

      // Today, where `up` puts it: under the home folder.
      const home = mkdtempSync(join(homedir(), '.nodal-probe-'));
      dirs.push(home);
      const homeData = join(home, 'pg-data');
      clusters.push({ pgCtl: b.pgCtl, data: homeData });
      let started = Date.now();
      let todayHome = 'started';
      try {
        const h = await startEmbeddedPostgres(
          homeData,
          await pickFreePort(),
          PASSWORD,
          join(home, 'logs'),
        );
        await h.stop();
      } catch (err) {
        todayHome = (err as Error).message;
      }
      say(
        `b: today, data under the home folder (${homeData}): ${JSON.stringify(todayHome.slice(0, 2000))} in ${Date.now() - started} ms`,
      );

      // Today, in a folder every account can reach.
      const open = scratch();
      chmodSync(open, 0o755);
      const openData = join(open, 'pg-data');
      clusters.push({ pgCtl: b.pgCtl, data: openData });
      started = Date.now();
      let todayOpen = 'started';
      try {
        const h = await startEmbeddedPostgres(
          openData,
          await pickFreePort(),
          PASSWORD,
          join(open, 'logs'),
        );
        await h.stop();
      } catch (err) {
        todayOpen = (err as Error).message;
      }
      say(
        `b: today, data in an open folder: ${JSON.stringify(todayOpen.slice(0, 2000))} in ${Date.now() - started} ms`,
      );

      // pg_ctl as root.
      const asRoot = await execa(b.pgCtl, ['start', '-D', openData, '-w', '-t', '30'], {
        reject: false,
      });
      say(
        `b: pg_ctl start as root: exit ${String(asRoot.exitCode)}, ${JSON.stringify(String(asRoot.stderr).slice(0, 500))}`,
      );

      // pg_ctl under the account the package created.
      const uid = await execa('id', ['-u', 'postgres'], { reject: false });
      const gid = await execa('id', ['-g', 'postgres'], { reject: false });
      say(
        `b: account postgres: uid ${String(uid.stdout)} (exit ${String(uid.exitCode)}), gid ${String(gid.stdout)}`,
      );
      if (uid.exitCode !== 0) {
        say('b: no postgres account: pg_ctl under that account not measured');
        expect.soft(uid.exitCode, 'the package created a postgres account').toBe(0);
        return;
      }
      const ids = { uid: Number(uid.stdout), gid: Number(gid.stdout) };
      // A cluster of its own, in a folder that account owns, made by initdb
      // under that account, with its log there too: what pg_ctl does under the
      // account, apart from where today's start puts its logs.
      const own = join(open, 'own');
      mkdirSync(own, { recursive: true });
      chownSync(own, ids.uid, ids.gid);
      const ownData = join(own, 'data');
      const init = await execa(
        b.initdb,
        ['-D', ownData, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
        { reject: false, timeout: 180_000, ...ids },
      );
      say(
        `b: initdb under the postgres account: exit ${String(init.exitCode)} ${String(init.stderr).slice(-300)}`,
      );
      clusters.push({ pgCtl: b.pgCtl, data: ownData, ...ids });
      const log = join(own, 'pg_ctl.log');
      const port = await pickFreePort();
      const start = await execa(
        b.pgCtl,
        ['start', '-D', ownData, '-o', `-p ${port}`, '-l', log, '-w', '-t', '60'],
        { reject: false, ...ids, stdio: 'ignore' },
      );
      const read = start.exitCode === 0 ? await connectAndRead(ownData, port, 'trust') : 'no';
      const stopAsRoot = await execa(b.pgCtl, ['stop', '-D', ownData, '-m', 'fast', '-w'], {
        reject: false,
      });
      const stop = await execa(b.pgCtl, ['stop', '-D', ownData, '-m', 'fast', '-w', '-t', '30'], {
        reject: false,
        ...ids,
      });
      say(
        `b: pg_ctl under the postgres account: start ${String(start.exitCode)}, connection reads ${JSON.stringify(read)}, ` +
          `stop as root ${String(stopAsRoot.exitCode)} ${JSON.stringify(String(stopAsRoot.stderr).slice(0, 200))}, ` +
          `stop under the account ${String(stop.exitCode)}; log ${JSON.stringify(tail(log, 800))}`,
      );
      expect.soft(start.exitCode, 'pg_ctl start under the postgres account').toBe(0);
      expect.soft(stop.exitCode, 'pg_ctl stop under the postgres account').toBe(0);
    }, 900_000);
  },
);

// ── c ──────────────────────────────────────────────────────────────────────

type Event = 'ctrl-c' | 'close' | 'kill';

/** Deliver a terminal event to the launcher, the way a terminal does. */
async function deliver(event: Event, launcherPid: number): Promise<string> {
  if (!WIN) {
    if (event === 'kill') {
      process.kill(launcherPid, 'SIGKILL'); // kill-by-pid: the launcher we started, killed outright on purpose
      return 'SIGKILL to the launcher';
    }
    const signal = event === 'ctrl-c' ? 'SIGINT' : 'SIGHUP';
    // kill-by-pid: the process group of the launcher we started, as a terminal does
    process.kill(-launcherPid, signal);
    return `${signal} to the launcher's process group`;
  }
  if (event === 'kill') {
    process.kill(launcherPid); // kill-by-pid: the launcher we started, killed outright on purpose
    return 'TerminateProcess on the launcher';
  }
  const script = `
$sig = @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
'@
Add-Type -MemberDefinition $sig -Name NodalCtl -Namespace Probe | Out-Null
[Probe.NodalCtl]::FreeConsole() | Out-Null
if (-not [Probe.NodalCtl]::AttachConsole(${launcherPid})) { 'ATTACH_FAILED ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error(); exit 3 }
[Probe.NodalCtl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
if ('${event}' -eq 'ctrl-c') {
  'CTRL_C ' + [Probe.NodalCtl]::GenerateConsoleCtrlEvent(0, 0)
} else {
  $h = [Probe.NodalCtl]::GetConsoleWindow()
  $c = New-Object System.Text.StringBuilder 256
  [Probe.NodalCtl]::GetClassName($h, $c, 256) | Out-Null
  'CLOSE hwnd ' + $h + ' class ' + $c
  [Probe.NodalCtl]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
}
`;
  const r = await runWindowsPowerShell(script, 60_000);
  return `${event} through the launcher's console: exit ${String(r.exitCode)}, ${r.stdout.trim()} ${r.stderr.trim().slice(0, 300)}`;
}

interface Form {
  name: string;
  mode: 'today' | 'pg_ctl' | 'pg_ctl_a3' | 'pg_ctl_w' | 'pg_ctl_wp';
  signals: string;
}
const TODAY: Form = { name: 'today', mode: 'today', signals: '' };
const PG_CTL_AS_UP: Form = {
  name: "pg_ctl, up's handlers (SIGINT, SIGTERM)",
  mode: 'pg_ctl',
  signals: 'SIGINT,SIGTERM',
};
const PG_CTL_ALL: Form = {
  name: 'pg_ctl, handlers SIGINT, SIGTERM, SIGHUP, SIGBREAK',
  mode: 'pg_ctl',
  signals: 'SIGINT,SIGTERM,SIGHUP,SIGBREAK',
};

async function foreground(form: Form, event: Event, b: Bins): Promise<string> {
  const base = scratch();
  const data = join(base, 'data');
  const logDir = join(base, 'logs');
  mkdirSync(logDir, { recursive: true });
  const status = join(base, 'status.txt');
  writeFileSync(status, '');
  if (form.mode !== 'today') {
    const failed = await initCluster(b.initdb, data);
    if (failed !== null) return `${form.name} / ${event}: ${failed}`;
  }
  clusters.push({ pgCtl: b.pgCtl, data });
  const port = await pickFreePort();
  const args = [
    '--import',
    'tsx',
    fixture,
    form.mode,
    data,
    String(port),
    logDir,
    form.signals || '-',
    status,
  ];
  // A terminal: on Windows a console of its own, opened by `start` (a new
  // console, as a terminal gives the program typed in it; `conhost.exe
  // <command>` returned 0 without running it on the hosted image, runs
  // 50388179678 and 50390311886), elsewhere a process group and session of its
  // own, as a shell gives a foreground job. `start` returns at once: on
  // Windows the wait ends on the launcher's own word, not on that exit.
  const child = WIN
    ? spawn(
        process.env['ComSpec'] ?? 'cmd.exe',
        [
          '/d',
          '/s',
          '/c',
          `"start "nodal-fg" /min "${process.execPath}" ${args.map((a) => `"${a}"`).join(' ')}"`,
        ],
        { cwd: cliDir, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true },
      )
    : spawn(process.execPath, args, { cwd: cliDir, stdio: 'ignore', detached: true });
  let exited: string | null = null;
  child.on('error', (err) => (exited = `spawn error: ${err.message}`));
  child.on('exit', (code, signal) => (exited = `exit ${String(code)} ${String(signal)}`));
  const deadline = Date.now() + 180_000;
  let ready: RegExpExecArray | null = null;
  while (Date.now() < deadline) {
    const said = readFileSync(status, 'utf8');
    ready = /READY (\d+) (\d+)/.exec(said);
    if (ready !== null || /FAILED|ERROR/.test(said) || (!WIN && exited !== null)) break;
    await sleep(250);
  }
  if (ready === null) {
    return `${form.name} / ${event}: launcher never ready (${WIN ? 'start' : 'launcher'}: ${String(exited)}); it said ${JSON.stringify(readFileSync(status, 'utf8').slice(0, 1500))}; ${logFolder(logDir)}`;
  }
  const launcherPid = Number(ready[1]);
  const pmPid = Number(ready[2]);
  await sleep(1_000);
  const how = await deliver(event, launcherPid);
  const t0 = Date.now();
  let launcherGone: number | null = null;
  let postmasterGone: number | null = null;
  while (Date.now() - t0 < 30_000 && postmasterGone === null) {
    if (launcherGone === null && !alive(launcherPid)) launcherGone = Date.now() - t0;
    if (!alive(pmPid)) postmasterGone = Date.now() - t0;
    await sleep(200);
  }
  if (launcherGone === null && !alive(launcherPid)) launcherGone = Date.now() - t0;
  const lockLeft = existsSync(join(data, 'postmaster.pid'));
  let after: string;
  if (postmasterGone === null) {
    // What `down` does next: the stop by the data folder's lockfile.
    const stopped = await stopOrphanPostgres(pmPid, data);
    await sleep(1_000);
    after = `postmaster still alive after 30 s; down's stop (stopOrphanPostgres): ${String(stopped)}, postmaster alive after it: ${String(alive(pmPid))}, lockfile left: ${String(existsSync(join(data, 'postmaster.pid')))}`;
  } else {
    // What the next start does on this folder.
    const port2 = await pickFreePort();
    if (form.mode === 'today') {
      try {
        const h = await startEmbeddedPostgres(data, port2, PASSWORD, logDir);
        await h.stop();
        after = 'next start (startEmbeddedPostgres): started and stopped';
      } catch (err) {
        after = `next start (startEmbeddedPostgres) failed: ${(err as Error).message.slice(0, 600)}`;
      }
    } else {
      const s = await execa(
        b.pgCtl,
        [
          'start',
          '-D',
          data,
          '-o',
          `-p ${port2}`,
          '-l',
          join(logDir, 'next.log'),
          '-w',
          '-t',
          '60',
        ],
        { reject: false, stdio: 'ignore' },
      );
      const e = await execa(b.pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
        reject: false,
      });
      after = `next start (pg_ctl start): ${String(s.exitCode)}, stop ${String(e.exitCode)}; ${tail(join(logDir, 'next.log'), 300)}`;
    }
  }
  if (alive(launcherPid)) {
    process.kill(launcherPid); // kill-by-pid: the launcher we started, still there after the measurement
  }
  return (
    `${form.name} / ${event}: ${how}; launcher gone after ${String(launcherGone)} ms, ` +
    `postmaster gone after ${String(postmasterGone)} ms, lockfile left ${String(lockLeft)} ` +
    `(left = not a clean shutdown); launcher said ${JSON.stringify(readFileSync(status, 'utf8'))}; ${after}`
  );
}

describe.runIf(want('c') && !ROOT)(
  'EXPERIMENT c: the foreground, today and through pg_ctl @cap:installer-et-demarrer/moteur',
  () => {
    const CASES: Array<[Form, Event]> = [
      [TODAY, 'ctrl-c'],
      [PG_CTL_AS_UP, 'ctrl-c'],
      [TODAY, 'close'],
      [PG_CTL_AS_UP, 'close'],
      [PG_CTL_ALL, 'close'],
      [TODAY, 'kill'],
      [PG_CTL_AS_UP, 'kill'],
    ];
    for (const [form, event] of CASES) {
      it(`${form.name} / ${event}`, async () => {
        const b = await binaries();
        const line = await foreground(form, event, b);
        say(`c: ${line}`);
        expect(line).toContain(event);
      }, 600_000);
    }
  },
);

// ── d ──────────────────────────────────────────────────────────────────────

type Failure = 'port taken' | 'wrong setting' | 'other version';

async function earlyFailure(failure: Failure, form: 'today' | 'pg_ctl', b: Bins): Promise<string> {
  const base = scratch();
  const data = join(base, 'data');
  const logDir = join(base, 'logs');
  mkdirSync(logDir, { recursive: true });
  const failed = await initCluster(b.initdb, data);
  if (failed !== null) return `${failure} / ${form}: ${failed}`;
  clusters.push({ pgCtl: b.pgCtl, data });
  const port = await pickFreePort();
  const holder = createServer();
  if (failure === 'port taken') {
    await new Promise<void>((resolve) => holder.listen(port, resolve));
  } else if (failure === 'wrong setting') {
    appendFileSync(join(data, 'postgresql.conf'), '\nnodal_probe_unknown_setting = on\n');
  } else {
    writeFileSync(join(data, 'PG_VERSION'), '16\n');
  }
  const t0 = Date.now();
  let line: string;
  try {
    if (form === 'today') {
      try {
        const started = startEmbeddedPostgres(data, port, PASSWORD, logDir);
        const outcome = await Promise.race([
          started.then((h) => h),
          sleep(60_000).then(() => null),
        ]);
        if (outcome === null) {
          line = 'had not returned after 60 s (left running in the background of this test)';
          started.then((h) => h.stop()).catch(() => {});
        } else {
          await outcome.stop();
          line = `started anyway in ${Date.now() - t0} ms`;
        }
      } catch (err) {
        line = `failed in ${Date.now() - t0} ms; the person reads: ${JSON.stringify((err as Error).message.slice(0, 2500))}`;
      }
    } else {
      const log = join(logDir, 'pg_ctl.log');
      const r = await execa(
        b.pgCtl,
        ['start', '-D', data, '-o', `-p ${port}`, '-l', log, '-w', '-t', '60'],
        { reject: false, timeout: 120_000 },
      );
      if (r.exitCode === 0) {
        await execa(b.pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
          reject: false,
        });
      }
      line = `exit ${String(r.exitCode)} in ${Date.now() - t0} ms; pg_ctl said ${JSON.stringify(
        `${String(r.stdout)} ${String(r.stderr)}`.trim().slice(0, 800),
      )}; the log holds ${JSON.stringify(tail(log, 2000))}`;
    }
  } finally {
    holder.close();
  }
  return `${failure} / ${form}: ${line}`;
}

describe.runIf(want('d') && !ROOT)(
  'EXPERIMENT d: early failures, today and through pg_ctl @cap:installer-et-demarrer/moteur',
  () => {
    for (const failure of ['port taken', 'wrong setting', 'other version'] as const) {
      for (const form of ['today', 'pg_ctl'] as const) {
        it(`${failure} / ${form}`, async () => {
          const line = await earlyFailure(failure, form, await binaries());
          say(`d: ${line}`);
          expect(line).toContain(failure);
        }, 300_000);
      }
    }
  },
);

// ── a3 ─────────────────────────────────────────────────────────────────────
//
// The start form where NOTHING of the person reaches pg_ctl's shell line, the
// installation folder included:
//   · `cwd` = the installation's `bin` folder, given to spawn;
//   · `-p ./postgres` (`.\\postgres` on Windows), a constant. pg_ctl.c: `case 'p'`
//     sets `exec_path = pg_strdup(optarg)` (l.2319), and do_start looks the
//     postgres binary up next to pg_ctl only when `exec_path == NULL` (l.951-952);
//   · no `-l`: the line is then `exec "%s" %s%s < "%s" 2>&1` (l.494-495; Windows
//     l.560-561) and the postmaster writes where pg_ctl's own output goes. That
//     output is a FILE the launcher opens itself on the log, never a pipe;
//   · the data folder through PGDATA, without -D (a2).
// The installation is copied AFTER creation into folders named like the a2
// cases; a folder the shell would run must leave no witness.
//
// The launcher is a plain script run by node: it opens the log, starts pg_ctl
// with that file as its output, waits for it, writes what it saw, and exits.
// On Windows it is run two ways: with a console of its own (hidden, as `up`
// in a terminal, autostart's headless conhost or a service of #1274 would
// have) and with none (DETACHED_PROCESS, as the detached `up` has today).
// libuv sets CREATE_NO_WINDOW only when no stdio entry is an inherited
// descriptor (src/win/process.c, `UV_INHERIT_FD`), and a file IS one: what
// the console-less case does with that is measured, not assumed.

const LAUNCHER = `
const { openSync, closeSync, writeFileSync, appendFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const o = JSON.parse(process.argv[2]);
const say = (x) => writeFileSync(o.status, JSON.stringify(x));
try {
  const fd = o.output === 'file' ? openSync(o.log, 'a') : null;
  const t0 = Date.now();
  const c = spawn(o.pgCtl, o.args, {
    cwd: o.cwd,
    env: o.envExact ?? { ...process.env, ...o.env },
    stdio: fd !== null ? ['ignore', fd, fd] : o.output === 'pipes' ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    windowsHide: true,
  });
  if (fd !== null) closeSync(fd);
  let said = '';
  let done = false;
  const take = (d) => {
    if (!done) said += d.toString();
    else appendFileSync(o.status + '.after', '[' + (Date.now() - t0) + ' ms] ' + d.toString());
  };
  if (o.output === 'pipes') {
    c.stdout.on('data', take);
    c.stderr.on('data', take);
    c.stdout.on('end', () => appendFileSync(o.status + '.events', 'stdout end at ' + (Date.now() - t0) + ' ms\\n'));
    c.stderr.on('end', () => appendFileSync(o.status + '.events', 'stderr end at ' + (Date.now() - t0) + ' ms\\n'));
  }
  c.on('error', (e) => { say({ error: e.message }); process.exit(2); });
  c.on('exit', (code) => {
    const ms = Date.now() - t0;
    // What pg_ctl wrote just before exiting may arrive a moment after the exit.
    setTimeout(() => {
      done = true;
      say({ code, ms, pgCtlPid: c.pid, launcherPid: process.pid, said: o.output === 'pipes' ? said : undefined });
      if (o.linger) {
        setTimeout(() => process.exit(0), o.linger);
        return;
      }
      if (o.output === 'pipes') { c.stdout.destroy(); c.stderr.destroy(); }
      process.exit(0);
    }, o.output === 'pipes' ? 200 : 0);
  });
} catch (e) {
  say({ error: e.message });
  process.exit(3);
}
`;

type LauncherKind = 'console' | 'no console';

/**
 * The two start forms measured:
 *   · `a3`: see above;
 *   · `w`: pg_ctl's output is NOT inherited (stdio ignore), so libuv gives it
 *     a hidden console of its own; the log reaches pg_ctl as `-l postgres.log`,
 *     a constant relative name in the log folder given as `cwd`; no `-p`:
 *     pg_ctl finds postgres next to itself (find_other_exec, `"%s" -V` through
 *     popen, exec.c l.330-332), the same lookup the postmaster itself makes at
 *     every start under EXEC_BACKEND (postmaster.c l.1470-1475).
 */
type StartForm = 'a3' | 'w' | 'wp';

interface A3Start {
  pgCtl: {
    code?: number;
    ms?: number;
    pgCtlPid?: number;
    launcherPid?: number;
    said?: string;
    error?: string;
  } | null;
  status: string;
  launcherReturnedMs: number | null;
  launcherPid: number;
  desktop: string;
}

/** Starts the cluster in `data` through the a3 form, from a launcher of the kind given. */
async function startA3(
  bin: string,
  data: string,
  log: string,
  postOpts: string,
  kind: LauncherKind,
  form: StartForm = 'a3',
  linger = 0,
  launchEnv?: NodeJS.ProcessEnv,
): Promise<A3Start> {
  const base = scratch();
  const script = join(base, 'launcher.cjs');
  const status = join(base, 'status.json');
  writeFileSync(script, LAUNCHER);
  // The launcher is source in a template literal: an escape the template eats
  // (a `\n` inside one of its strings) breaks it, and a launcher that does not
  // parse starts nothing. That is what run 50404319062 measured for every wp
  // case, reported as "START FAILS" with the tests green. Checked first, so a
  // broken launcher is a red test, never a start that "fails".
  const checked = await execa(process.execPath, ['--check', script], { reject: false });
  if (checked.exitCode !== 0) {
    throw new Error(`the launcher script does not parse: ${String(checked.stderr)}`);
  }
  const exe = WIN ? '.exe' : '';
  const o =
    form === 'a3'
      ? {
          pgCtl: join(bin, `pg_ctl${exe}`),
          cwd: bin,
          args: [
            'start',
            '-p',
            WIN ? '.\\postgres' : './postgres',
            '-o',
            postOpts,
            '-w',
            '-t',
            '60',
          ],
          env: { PGDATA: data },
          output: 'file',
          log,
          status,
        }
      : {
          pgCtl: join(bin, `pg_ctl${exe}`),
          cwd: dirname(log),
          args: ['start', '-l', basename(log), '-o', postOpts, '-w', '-t', '60'],
          env: { PGDATA: data },
          output: form === 'wp' ? 'pipes' : 'ignore',
          linger,
          envExact: launchEnv !== undefined ? { ...launchEnv, PGDATA: data } : undefined,

          log,
          status,
        };
  const before = WIN ? await read() : null;
  const t0 = Date.now();
  const child = spawn(process.execPath, [script, JSON.stringify(o)], {
    stdio: kind === 'console' ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    detached: kind === 'no console',
    windowsHide: true,
  });
  if (kind === 'no console') child.unref();
  const launcherPid = child.pid ?? -1;
  let launcherErr = '';
  child.stderr?.on('data', (d: Buffer) => {
    launcherErr += d.toString();
  });
  // The launcher has returned when it has exited AND, for the one whose
  // output is a pipe, that pipe has closed: nothing it started holds it.
  const returned = new Promise<number>((resolve) => {
    if (kind === 'console') child.on('close', () => resolve(Date.now() - t0));
    else child.on('exit', () => resolve(Date.now() - t0));
  });
  // A launcher told to linger keeps its pipes open on purpose: the caller acts
  // while it is alive, so the wait is for its word, not for its exit.
  let launcherReturnedMs: number | null = null;
  if (linger > 0) {
    const end = Date.now() + 150_000;
    while (!existsSync(status) && Date.now() < end) await sleep(200);
  } else {
    launcherReturnedMs = await Promise.race([returned, sleep(150_000).then(() => null)]);
  }
  if (kind === 'no console') {
    // A detached child's exit is not always reported to its parent: the
    // status file is what says it has finished.
    const end = Date.now() + 150_000;
    while (!existsSync(status) && Date.now() < end) await sleep(200);
  }
  const pgCtl = existsSync(status)
    ? (JSON.parse(readFileSync(status, 'utf8')) as A3Start['pgCtl'])
    : null;
  // A start that did not reach pg_ctl measured nothing: red, with what the
  // launcher said, never a row reading "START FAILS".
  if (pgCtl === null) {
    throw new Error(
      `the launcher left no result (${kind}, ${form}): pg_ctl was never run; launcher stderr ${JSON.stringify(launcherErr.slice(-1500))}`,
    );
  }
  if (typeof pgCtl.code !== 'number') {
    throw new Error(
      `pg_ctl did not run to an exit code (${kind}, ${form}): ${JSON.stringify(pgCtl)}`,
    );
  }
  let desktop = '';
  if (WIN && before !== null) {
    // Two roots: the launcher, and pg_ctl. pg_ctl has exited by now, so the
    // tree from the launcher stops at it; what pg_ctl started (cmd, postgres,
    // a console created for pg_ctl) hangs from pg_ctl's own pid.
    const after = await read();
    const seen = consolesUnder(before, after, launcherPid);
    const fromPgCtl =
      pgCtl?.pgCtlPid !== undefined ? consolesUnder(before, after, pgCtl.pgCtlPid) : null;
    desktop =
      `consoles from the launcher ${JSON.stringify(seen.consoles)}, ` +
      `consoles from pg_ctl ${JSON.stringify(fromPgCtl?.consoles ?? 'pg_ctl pid unknown')}, ` +
      `new windows ${JSON.stringify(seen.newWindows)}, ` +
      `tree from pg_ctl ${JSON.stringify(fromPgCtl?.tree ?? [])}`;
  }
  return { pgCtl, launcherReturnedMs, launcherPid, desktop, status };
}

async function stopA3(bin: string, data: string): Promise<string> {
  const exe = WIN ? '.exe' : '';
  const r = await execa(join(bin, `pg_ctl${exe}`), ['stop', '-m', 'fast', '-w', '-t', '30'], {
    cwd: bin,
    env: { ...process.env, PGDATA: data },
    reject: false,
  });
  return `stop ${String(r.exitCode)}`;
}

function describeStart(s: A3Start): string {
  return (
    `pg_ctl ${JSON.stringify(s.pgCtl)}, launcher returned ${s.launcherReturnedMs === null ? 'NOT within 150 s' : `in ${s.launcherReturnedMs} ms`}` +
    (s.desktop !== '' ? `; ${s.desktop}` : '')
  );
}

for (const sf of ['a3', 'w'] as const) {
  describe.runIf(want(sf) && !ROOT && (sf === 'a3' || WIN))(
    `EXPERIMENT ${sf}: the start form ${sf}, the installation included @cap:installer-et-demarrer/moteur`,
    () => {
      it('the installation copied after creation into folders the shell reads', async () => {
        const b = await binaries();
        const nativeDir = dirname(dirname(b.pgCtl));
        const results: string[] = [];
        for (const [name, folder] of SHELL_FOLDERS) {
          const base = scratch();
          const odd = join(base, `q ${folder}`);
          mkdirSync(odd, { recursive: true });
          for (const placement of [
            'installation folder',
            'installation, data and log folders',
          ] as const) {
            const holder = placement === 'installation folder' ? join(base, 'plain') : odd;
            const data = join(holder, 'data');
            const logs = join(holder, 'logs');
            mkdirSync(logs, { recursive: true });
            // Created by the binaries where the package put them, as today.
            const failed = await initCluster(b.initdb, data);
            if (failed !== null) {
              const line = `${sf}, ${name}, ${placement}: ${failed}; witnesses ${JSON.stringify(witnesses(base))}`;
              results.push(neutral(line, folder));
              say(neutral(line, folder));
              continue;
            }
            // Then the installation is copied AFTER creation into the odd folder.
            const installation = join(odd, 'pg');
            if (!existsSync(installation)) cpSync(nativeDir, installation, { recursive: true });
            const bin = join(installation, 'bin');
            clusters.push({ pgCtl: join(bin, WIN ? 'pg_ctl.exe' : 'pg_ctl'), data });
            const port = await pickFreePort();
            const log = join(logs, 'postgres.log');
            const started = await startA3(bin, data, log, `-p ${port}`, 'console', sf);
            const ok = started.pgCtl?.code === 0;
            const read2 = ok ? await connectAndRead(data, port, 'trust') : 'no';
            const stop = ok ? await stopA3(bin, data) : 'not started';
            const text = tail(log, 20_000);
            const line =
              `${sf}, ${name}, ${placement}: ${describeStart(started)}, ${stop}, ` +
              `carried ${String(samePath(read2, data))} (${JSON.stringify(read2)}), ` +
              `log ready ${String(/ready to accept connections/.test(text))}, ` +
              `pg_ctl saw it ready ${String(/server started/.test(text))}, ` +
              `witnesses ${JSON.stringify(witnesses(base))}`;
            results.push(neutral(line, folder));
            say(neutral(ok ? line : `${line}; log ${JSON.stringify(tail(log, 800))}`, folder));
          }
        }
        // A measurement, one line per case above.
        expect(results).toHaveLength(SHELL_FOLDERS.length * 2);
      }, 1_500_000);

      for (const failure of ['wrong setting', 'port taken'] as const) {
        it(`an early failure, ${failure}: what reaches the log, and when the launcher returns`, async () => {
          const b = await binaries();
          const base = scratch();
          const data = join(base, 'data');
          const logs = join(base, 'logs');
          mkdirSync(logs, { recursive: true });
          const failed = await initCluster(b.initdb, data);
          if (failed !== null) throw new Error(failed);
          const bin = dirname(b.pgCtl);
          clusters.push({ pgCtl: b.pgCtl, data });
          const port = await pickFreePort();
          const holder = createServer();
          if (failure === 'port taken') {
            await new Promise<void>((resolve) => holder.listen(port, resolve));
          } else {
            appendFileSync(join(data, 'postgresql.conf'), '\nnodal_probe_unknown_setting = on\n');
          }
          const log = join(logs, 'postgres.log');
          let line: string;
          try {
            const started = await startA3(bin, data, log, `-p ${port}`, 'console', sf);
            if (started.pgCtl?.code === 0) await stopA3(bin, data);
            line = `${sf}, ${failure}: ${describeStart(started)}; the log holds ${JSON.stringify(tail(log, 2500))}`;
          } finally {
            holder.close();
          }
          say(line);
          expect(line).toContain(failure);
        }, 300_000);
      }

      // The terminal events, with pg_ctl started in the a3 form from a launcher
      // in a terminal: with no handler at all (a `--detach` start leaves the
      // cluster behind in that terminal's console), and with every handler of
      // condition (i). On Windows pg_ctl shares the launcher's console here
      // (see the head of a3): what the console's events then do to the
      // postmaster is the measurement.
      const mode = sf === 'a3' ? 'pg_ctl_a3' : 'pg_ctl_w';
      const A3_NONE: Form = { name: `pg_ctl ${sf} form, no handler`, mode, signals: '' };
      const A3_ALL: Form = {
        name: `pg_ctl ${sf} form, handlers SIGINT, SIGTERM, SIGHUP, SIGBREAK`,
        mode,
        signals: 'SIGINT,SIGTERM,SIGHUP,SIGBREAK',
      };
      const TERMINAL: Array<[Form, Event]> = [
        [A3_NONE, 'ctrl-c'],
        [A3_NONE, 'close'],
        [A3_ALL, 'ctrl-c'],
        [A3_ALL, 'close'],
      ];
      for (const [form, event] of TERMINAL) {
        it(`${form.name} / ${event}`, async () => {
          const line = await foreground(form, event, await binaries());
          say(`${sf} terminal: ${line}`);
          expect(line).toContain(event);
        }, 600_000);
      }

      it.runIf(WIN && sf === 'w')(
        'the installation in a folder named with !, with cmd delayed expansion at its default and set in each hive',
        async () => {
          const b = await binaries();
          const nativeDir = dirname(dirname(b.pgCtl));
          const base = scratch();
          const folder = 'a!PATH!b';
          const installation = join(base, `q ${folder}`, 'pg');
          cpSync(nativeDir, installation, { recursive: true });
          const bin = join(installation, 'bin');
          // cmd reads DelayedExpansion from HKLM, then from HKCU (`cmd /?`:
          // "... can also be enabled by the DelayedExpansion registry value").
          // Both are read first, set one at a time, and put back as they were.
          const HIVES = {
            HKLM: 'HKLM\\Software\\Microsoft\\Command Processor',
            HKCU: 'HKCU\\Software\\Microsoft\\Command Processor',
          } as const;
          const query = async (key: string): Promise<string> => {
            const r = await execa('reg', ['query', key, '/v', 'DelayedExpansion'], {
              reject: false,
            });
            return r.exitCode === 0
              ? (String(r.stdout).trim().split(/\s+/).pop() ?? '?')
              : 'absent';
          };
          const original = { HKLM: await query(HIVES.HKLM), HKCU: await query(HIVES.HKCU) };
          say(`w, delayed expansion as found on the runner: ${JSON.stringify(original)}`);
          const put = async (hive: keyof typeof HIVES, value: string): Promise<void> => {
            if (value === 'absent') {
              await execa('reg', ['delete', HIVES[hive], '/v', 'DelayedExpansion', '/f'], {
                reject: false,
              });
              return;
            }
            const r = await execa(
              'reg',
              ['add', HIVES[hive], '/v', 'DelayedExpansion', '/t', 'REG_DWORD', '/d', value, '/f'],
              { reject: false },
            );
            if (r.exitCode !== 0) {
              throw new Error(`reg add ${hive} exit ${String(r.exitCode)}: ${String(r.stderr)}`);
            }
          };
          const lines: string[] = [];
          try {
            for (const setting of ['default', 'HKLM = 1', 'HKCU = 1'] as const) {
              await put('HKLM', setting === 'HKLM = 1' ? '1' : 'absent');
              await put('HKCU', setting === 'HKCU = 1' ? '1' : 'absent');
              // a3 gives pg_ctl the constant `.\postgres`: the only line
              // carrying the installation is then the postmaster's own popen.
              // w adds pg_ctl's own lookup, which takes the same popen.
              for (const form of ['a3', 'w'] as const) {
                const data = join(base, `data-${lines.length}`);
                const logs = join(base, `logs-${lines.length}`);
                mkdirSync(logs, { recursive: true });
                const failed = await initCluster(b.initdb, data);
                if (failed !== null) throw new Error(failed);
                clusters.push({ pgCtl: join(bin, 'pg_ctl.exe'), data });
                const port = await pickFreePort();
                const log = join(logs, 'postgres.log');
                const started = await startA3(bin, data, log, `-p ${port}`, 'console', form);
                const ok = started.pgCtl?.code === 0;
                const stop = ok ? await stopA3(bin, data) : 'not started';
                const line = neutral(
                  `w, delayed expansion ${setting}, form ${form}, installation folder: ` +
                    `${describeStart(started)}, ${stop}; log ${JSON.stringify(tail(log, 900))}`,
                  folder,
                );
                lines.push(line);
                say(line);
              }
            }
          } finally {
            // Put back as found: a value read as 0x1 / 0x0 is written back as 1 / 0.
            for (const hive of ['HKLM', 'HKCU'] as const) {
              const v = original[hive];
              await put(hive, v === 'absent' ? 'absent' : String(Number(v)));
            }
          }
          expect(lines).toHaveLength(6);
        },
        900_000,
      );

      it.runIf(WIN)(
        'a launcher with no console of its own (DETACHED_PROCESS)',
        async () => {
          const b = await binaries();
          const base = scratch();
          const data = join(base, 'data');
          const logs = join(base, 'logs');
          mkdirSync(logs, { recursive: true });
          const failed = await initCluster(b.initdb, data);
          if (failed !== null) throw new Error(failed);
          const bin = dirname(b.pgCtl);
          clusters.push({ pgCtl: b.pgCtl, data });
          const port = await pickFreePort();
          const log = join(logs, 'postgres.log');
          const started = await startA3(bin, data, log, `-p ${port}`, 'no console', sf);
          const ok = started.pgCtl?.code === 0;
          const read2 = ok ? await connectAndRead(data, port, 'trust') : 'no';
          const stop = ok ? await stopA3(bin, data) : 'not started';
          const line =
            `${sf}, no console: ${describeStart(started)}, ${stop}, carried ${String(samePath(read2, data))}, ` +
            `log ready ${String(/ready to accept connections/.test(tail(log, 20_000)))}`;
          say(line);
          expect(line).toContain('no console', sf);
        },
        300_000,
      );
    },
  );
}

// ── log ────────────────────────────────────────────────────────────────────
//
// The log given to pg_ctl is opened in APPEND (a3: the launcher opens it with
// 'a'; w: pg_ctl's `-l`). What is in it after several starts, one failing
// before the collector takes over (an unknown setting) and one failing after
// (the startup process without pg_wal), with Nodal's own logging settings
// (`applyPostgresLoggingConfig`): which lines belong to which start, and where
// the late failure is written.

describe.runIf(want('log') && !ROOT)(
  'EXPERIMENT log: what the start log holds after several starts @cap:installer-et-demarrer/moteur',
  () => {
    it('one start that works, one that fails before the collector, one that fails after it', async () => {
      const sf: StartForm = WIN ? 'w' : 'a3';
      const b = await binaries();
      const bin = dirname(b.pgCtl);
      const base = scratch();
      const data = join(base, 'data');
      const logs = join(base, 'logs');
      mkdirSync(logs, { recursive: true });
      const failed = await initCluster(b.initdb, data);
      if (failed !== null) throw new Error(failed);
      clusters.push({ pgCtl: b.pgCtl, data });
      applyPostgresLoggingConfig(data, logs);
      const log = join(logs, 'postgres.log');
      const conf = join(data, 'postgresql.conf');
      const original = readFileSync(conf, 'utf8');
      const size = (f: string): number => (existsSync(f) ? statSync(f).size : 0);
      const since = (f: string, from: number): string =>
        existsSync(f) ? readFileSync(f).subarray(from).toString('utf8') : '(no file)';
      const collectorFiles = (): string[] => readdirSync(logs).filter((f) => f !== 'postgres.log');
      const steps: Array<[string, () => void]> = [
        ['works', () => {}],
        [
          'unknown setting',
          () => writeFileSync(conf, `${original}\nnodal_probe_unknown_setting = on\n`),
        ],
        [
          'no pg_wal',
          () => {
            writeFileSync(conf, original);
            renameSync(join(data, 'pg_wal'), join(data, 'pg_wal.away'));
          },
        ],
      ];
      const report: string[] = [];
      for (const [name, prepare] of steps) {
        prepare();
        const from = size(log);
        const fromCollector = new Map(collectorFiles().map((f) => [f, size(join(logs, f))]));
        const port = await pickFreePort();
        const started = await startA3(bin, data, log, `-p ${port}`, 'console', sf);
        if (started.pgCtl?.code === 0) await stopA3(bin, data);
        const collector = collectorFiles()
          .map(
            (f) =>
              `${f}: ${JSON.stringify(since(join(logs, f), fromCollector.get(f) ?? 0).slice(-1500))}`,
          )
          .join(' | ');
        const line =
          `log, ${sf}, start "${name}": pg_ctl ${JSON.stringify(started.pgCtl)}; ` +
          `the start log grew from ${from} to ${size(log)} bytes, this start's part ` +
          `${JSON.stringify(since(log, from).slice(-2000))}; the collector's files, this start's part: ${collector || '(none)'}`;
        report.push(line);
        say(line);
      }
      say(`log, ${sf}, the whole start log after three starts: ${JSON.stringify(tail(log, 6000))}`);
      expect(report).toHaveLength(3);
    }, 600_000);
  },
);

// ── wp ─────────────────────────────────────────────────────────────────────
//
// Form w with pg_ctl's OWN output in pipes (`['ignore', 'pipe', 'pipe']`):
// libuv still sets CREATE_NO_WINDOW, a pipe not being an inherited descriptor
// (src/win/process.c, `UV_INHERIT_FD`), and what pg_ctl says before it has
// opened `-l` is no longer lost. pg_ctl hands its handles to cmd
// (`InheritStdHandles`, pg_ctl.c l.1744-1756), which holds them while the
// server lives; the server itself writes to the log through the `>> log 2>&1`
// of the line. The launcher reads until pg_ctl exits, then lets go.
//
// And a way to decide the installation-folder refusal that is neither a list
// of characters nor an imitation of the interpreter: ASK the interpreter. The
// postmaster passes its own path to `popen` (exec.c l.330-332), which on
// Windows is `pgwin32_popen` (port.h l.361-368): the command wrapped in one more
// pair of quotes (system.c l.86-108), run by `_popen`, i.e. `cmd.exe /c`. The
// probe runs the same line with a program that only prints its argument, and
// compares what comes back with the path given.

const PRINTER = `process.stdout.write(process.argv[2] ?? '(nothing)');\n`;

/** What `cmd.exe /c` makes of `path` on the line Postgres builds, and how long it took. */
async function askTheInterpreter(
  path: string,
  dir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ unchanged: boolean; ms: number; exit: number | undefined }> {
  const printer = join(dir, 'print-arg.cjs');
  if (!existsSync(printer)) writeFileSync(printer, PRINTER);
  // `"` + `"<program>" "<printer>" "<path>"` + `"`, as pgwin32_popen wraps
  // `"<path>" -V`: the path sits inside its own quotes, the whole inside one
  // more pair.
  const line = `""${process.execPath}" "${printer}" "${path}""`;
  const t0 = Date.now();
  // The UCRT's _popen runs `<COMSPEC> /c <command>`, COMSPEC read from the
  // process's own environment, `cmd.exe` when it is unset (popen.cpp,
  // get_comspec and slash_c): the same program, the same single option, from
  // the environment the start will have.
  const comspec =
    Object.entries(env).find(([k]) => k.toUpperCase() === 'COMSPEC')?.[1] ?? 'cmd.exe';
  const r = await execa(comspec, ['/c', line], {
    env,
    extendEnv: false,
    windowsVerbatimArguments: true,
    windowsHide: true,
    reject: false,
    timeout: 30_000,
  });
  const returned = String(r.stdout);
  return { unchanged: returned === path, ms: Date.now() - t0, exit: r.exitCode };
}

const DE_KEYS = {
  HKLM: 'HKLM\\Software\\Microsoft\\Command Processor',
  HKCU: 'HKCU\\Software\\Microsoft\\Command Processor',
} as const;

async function readDelayedExpansion(hive: keyof typeof DE_KEYS): Promise<string> {
  const r = await execa('reg', ['query', DE_KEYS[hive], '/v', 'DelayedExpansion'], {
    reject: false,
  });
  return r.exitCode === 0 ? (String(r.stdout).trim().split(/\s+/).pop() ?? '?') : 'absent';
}

async function putDelayedExpansion(hive: keyof typeof DE_KEYS, value: string): Promise<void> {
  if (value === 'absent') {
    await execa('reg', ['delete', DE_KEYS[hive], '/v', 'DelayedExpansion', '/f'], {
      reject: false,
    });
    return;
  }
  const r = await execa(
    'reg',
    ['add', DE_KEYS[hive], '/v', 'DelayedExpansion', '/t', 'REG_DWORD', '/d', value, '/f'],
    { reject: false },
  );
  if (r.exitCode !== 0) throw new Error(`reg add ${hive} exit ${String(r.exitCode)}`);
}

/**
 * Folders whose rewriting depends on what the interpreter knows, not on a
 * character: two dynamic variables, absent from every environment and expanded
 * all the same; and a name defined in only one of the two environments, the
 * CLI's and the one the start is given.
 */
const WP_EXTRA_FOLDERS: Array<[string, string]> = [
  ['a dynamic %NAME% (CD)', 'a%CD%b'],
  ['a dynamic %NAME% (RANDOM)', 'a%RANDOM%b'],
  ['a %NAME% defined only in the launch environment', 'a%NODAL_PROBE_LAUNCH_ONLY%b'],
  ['a %NAME% defined only in the CLI environment', 'a%NODAL_PROBE_CLI_ONLY%b'],
];

describe.runIf(want('wp') && WIN)(
  'EXPERIMENT wp: pg_ctl output in pipes, and the interpreter asked @cap:installer-et-demarrer/moteur',
  () => {
    it('every folder, under each delayed-expansion setting: what the interpreter returns, and whether the start works', async () => {
      const b = await binaries();
      const nativeDir = dirname(dirname(b.pgCtl));
      const original = {
        HKLM: await readDelayedExpansion('HKLM'),
        HKCU: await readDelayedExpansion('HKCU'),
      };
      say(`wp, delayed expansion as found on the runner: ${JSON.stringify(original)}`);
      const lines: string[] = [];
      // The CLI's environment and the start's differ by two names, one each.
      process.env['NODAL_PROBE_CLI_ONLY'] = 'cli';
      const launchEnv: NodeJS.ProcessEnv = { ...process.env, NODAL_PROBE_LAUNCH_ONLY: 'launch' };
      delete launchEnv['NODAL_PROBE_CLI_ONLY'];
      const folders = [...SHELL_FOLDERS, ...WP_EXTRA_FOLDERS];
      try {
        // One copy of the installation per folder, made once.
        const prepared = folders.map(([name, folder]) => {
          const base = scratch();
          const odd = join(base, `q ${folder}`);
          mkdirSync(odd, { recursive: true });
          let copied = true;
          try {
            cpSync(nativeDir, join(odd, 'pg'), { recursive: true });
          } catch {
            copied = false;
          }
          return { name, folder, base, odd, copied };
        });
        for (const setting of ['default', 'HKLM = 1', 'HKCU = 1'] as const) {
          await putDelayedExpansion('HKLM', setting === 'HKLM = 1' ? '1' : 'absent');
          await putDelayedExpansion('HKCU', setting === 'HKCU = 1' ? '1' : 'absent');
          for (const p of prepared) {
            for (const placement of [
              'installation folder',
              'installation, data and log folders',
            ] as const) {
              const n = lines.length;
              const holder =
                placement === 'installation folder'
                  ? join(p.base, `plain-${n}`)
                  : join(p.odd, `c-${n}`);
              const data = join(holder, 'data');
              const logs = join(holder, 'logs');
              const bin = join(p.odd, 'pg', 'bin');
              // The path as the postmaster passes it: find_my_exec's result,
              // canonicalised with forward slashes (exec.c, canonicalize_path).
              const asked = p.copied
                ? await askTheInterpreter(`${toPosixPath(bin)}/postgres.exe`, p.base, launchEnv)
                : null;
              let line: string;
              try {
                mkdirSync(logs, { recursive: true });
              } catch (err) {
                line = `wp, ${setting}, ${p.name}, ${placement}: folders not created (${(err as Error).message})`;
                lines.push(neutral(line, p.folder));
                say(neutral(line, p.folder));
                continue;
              }
              const failed = await initCluster(b.initdb, data);
              const askedText =
                asked === null
                  ? 'installation not copied'
                  : `interpreter returned it ${asked.unchanged ? 'UNCHANGED' : 'REWRITTEN'} (exit ${String(asked.exit)}, ${asked.ms} ms)`;
              if (failed !== null) {
                line = `wp, ${setting}, ${p.name}, ${placement}: ${askedText}; ${failed}`;
              } else {
                clusters.push({ pgCtl: join(bin, 'pg_ctl.exe'), data });
                const port = await pickFreePort();
                const log = join(logs, 'postgres.log');
                const started = await startA3(
                  bin,
                  data,
                  log,
                  `-p ${port}`,
                  'console',
                  'wp',
                  0,
                  launchEnv,
                );
                const ok = started.pgCtl?.code === 0;
                const stop = ok ? await stopA3(bin, data) : 'not started';
                line =
                  `wp, ${setting}, ${p.name}, ${placement}: ${askedText}; START ${ok ? 'WORKS' : 'FAILS'} ` +
                  `(pg_ctl ${String(started.pgCtl?.code)}, ${stop}); pg_ctl said ${JSON.stringify((started.pgCtl?.said ?? '').slice(-700))}` +
                  (ok ? '' : `; log ${JSON.stringify(tail(log, 700))}`);
              }
              lines.push(neutral(line, p.folder));
              say(neutral(line, p.folder));
            }
          }
        }
      } finally {
        delete process.env['NODAL_PROBE_CLI_ONLY'];
        for (const hive of ['HKLM', 'HKCU'] as const) {
          const v = original[hive];
          await putDelayedExpansion(hive, v === 'absent' ? 'absent' : String(Number(v)));
        }
      }
      expect(lines).toHaveLength(folders.length * 2 * 3);
    }, 2_400_000);

    for (const kind of ['console', 'no console'] as const) {
      it(`a launcher ${kind === 'console' ? 'with' : 'without'} a console that exits once pg_ctl has returned (the --detach shape)`, async () => {
        const b = await binaries();
        const base = scratch();
        const data = join(base, 'data');
        const logs = join(base, 'logs');
        mkdirSync(logs, { recursive: true });
        const failed = await initCluster(b.initdb, data);
        if (failed !== null) throw new Error(failed);
        const bin = dirname(b.pgCtl);
        clusters.push({ pgCtl: b.pgCtl, data });
        const port = await pickFreePort();
        const log = join(logs, 'postgres.log');
        const started = await startA3(bin, data, log, `-p ${port}`, kind, 'wp');
        const launcherPid = started.pgCtl?.launcherPid;
        await sleep(1_000);
        const launcherAlive = launcherPid !== undefined && alive(launcherPid);
        const read2 = started.pgCtl?.code === 0 ? await connectAndRead(data, port, 'trust') : 'no';
        const stop = started.pgCtl?.code === 0 ? await stopA3(bin, data) : 'not started';
        const line =
          `wp, launcher ${kind}: ${describeStart(started)}; launcher alive 1 s after pg_ctl returned: ${String(launcherAlive)}; ` +
          `the server answers after the launcher left: ${String(samePath(read2, data))}; ${stop}; ` +
          `pg_ctl said ${JSON.stringify(started.pgCtl?.said ?? '')}`;
        say(line);
        expect(line).toContain('launcher');
      }, 300_000);
    }

    // The terminal events of the w form, with pg_ctl's output in pipes the
    // launcher reads until pg_ctl exits: does closing the terminal still leave
    // the server to the handlers, as it did with the output ignored?
    const WP_NONE: Form = { name: 'pg_ctl wp form, no handler', mode: 'pg_ctl_wp', signals: '' };
    const WP_ALL: Form = {
      name: 'pg_ctl wp form, handlers SIGINT, SIGTERM, SIGHUP, SIGBREAK',
      mode: 'pg_ctl_wp',
      signals: 'SIGINT,SIGTERM,SIGHUP,SIGBREAK',
    };
    for (const [form, event] of [
      [WP_NONE, 'ctrl-c'],
      [WP_NONE, 'close'],
      [WP_ALL, 'ctrl-c'],
      [WP_ALL, 'close'],
    ] as Array<[Form, Event]>) {
      it(`${form.name} / ${event}`, async () => {
        const line = await foreground(form, event, await binaries());
        say(`wp terminal: ${line}`);
        // A launcher that never got the server up measured nothing: red.
        expect(line).not.toContain('never ready');
        expect(line).toContain(event);
      }, 600_000);
    }

    it('the launcher killed outright while the server runs, its pipes broken; and a launcher that keeps them open to the end', async () => {
      const b = await binaries();
      const bin = dirname(b.pgCtl);
      const report: string[] = [];
      for (const ending of ['killed', 'kept open'] as const) {
        const base = scratch();
        const data = join(base, 'data');
        const logs = join(base, 'logs');
        mkdirSync(logs, { recursive: true });
        const failed = await initCluster(b.initdb, data);
        if (failed !== null) throw new Error(failed);
        clusters.push({ pgCtl: b.pgCtl, data });
        const port = await pickFreePort();
        const log = join(logs, 'postgres.log');
        const started = await startA3(bin, data, log, `-p ${port}`, 'console', 'wp', 60_000);
        const launcherPid = started.pgCtl?.launcherPid;
        const before = await connectAndRead(data, port, 'trust');
        let how = '';
        if (ending === 'killed' && launcherPid !== undefined) {
          process.kill(launcherPid); // kill-by-pid: the launcher this test started, killed outright on purpose
          await sleep(3_000);
          how = `launcher killed, alive after: ${String(alive(launcherPid))}`;
        }
        const during = await connectAndRead(data, port, 'trust');
        // Work for the server while the pipes are broken (killed) or open
        // (kept open): connections, a checkpoint.
        const stop = await stopA3(bin, data);
        await sleep(2_000);
        const port2 = await pickFreePort();
        const again = await startA3(bin, data, log, `-p ${port2}`, 'console', 'wp');
        const stop2 = again.pgCtl?.code === 0 ? await stopA3(bin, data) : 'not started';
        if (ending === 'kept open' && launcherPid !== undefined) {
          // Let it reach its own end, then read what it recorded.
          for (let i = 0; i < 70 && alive(launcherPid); i++) await sleep(1_000);
        }
        const after = existsSync(`${started.status}.after`)
          ? readFileSync(`${started.status}.after`, 'utf8')
          : '(nothing)';
        const events = existsSync(`${started.status}.events`)
          ? readFileSync(`${started.status}.events`, 'utf8')
          : '(none)';
        const line =
          `wp, launcher ${ending}: pg_ctl ${String(started.pgCtl?.code)}; ${how}; server answered before ${String(samePath(before, data))}, ` +
          `after ${String(samePath(during, data))}; then ${stop}; next start ${String(again.pgCtl?.code)}, ${stop2}; ` +
          `written into the pipes after pg_ctl returned: ${JSON.stringify(after.slice(0, 1500))}; pipe events: ${JSON.stringify(events)}`;
        report.push(line);
        say(line);
      }
      expect(report).toHaveLength(2);
    }, 600_000);
  },
);
