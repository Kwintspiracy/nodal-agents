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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { pickFreePort } from '@nodal-agents/test-kit';
import {
  importEmbeddedPostgres,
  importEmbeddedPostgresBinaries,
} from '../lib/embedded-postgres-module.ts';
import { startEmbeddedPostgres, stopOrphanPostgres } from '../lib/postgres.ts';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';

const PG_PROBE = process.env['NODAL_PG_PROBE'] === '1';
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

describe.runIf(PG_PROBE && !ROOT)(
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
      ['a command after &', `a&mkdir ${WITNESS}&b`],
    ]
  : [
      ['space, &, parentheses, non-ASCII', 'a b&c(d) é字'],
      ['dollar', 'a$HOME b'],
      ['double quote', 'a"b'],
      ['backslash', 'a\\b'],
      ['single quote', "a'b"],
      ['a command in $()', `a$(touch ${WITNESS})b`],
      ['a command in backticks', `a\`touch ${WITNESS}\`b`],
      ['a command after ;', `a;touch ${WITNESS};b`],
    ];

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

describe.runIf(PG_PROBE && !ROOT)(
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
            results.push(line);
            say(line);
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
          results.push(line);
          say(start.exitCode === 0 ? line : `${line}; log ${JSON.stringify(tail(log, 600))}`);
        }
      }
      // A measurement, one line per case above.
      expect(results).toHaveLength(SHELL_FOLDERS.length * 2);
    }, 900_000);
  },
);

// ── b ──────────────────────────────────────────────────────────────────────

describe.runIf(PG_PROBE && ROOT)(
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
  mode: 'today' | 'pg_ctl';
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
  if (form.mode === 'pg_ctl') {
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

describe.runIf(PG_PROBE && !ROOT)(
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

describe.runIf(PG_PROBE && !ROOT)(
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
