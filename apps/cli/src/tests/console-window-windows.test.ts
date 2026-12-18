// console-window-windows.test.ts — nothing Nodal starts to outlive its launcher
// may give a program it starts a console of its own (#1263).
//
// On Windows a console program started by a process that has no console gets a
// NEW console, and a new console has a window on the desktop. A process spawned
// by Node with `detached: true` has no console (libuv adds DETACHED_PROCESS), so
// every console program it starts opens a window: each backend of the embedded
// Postgres under `up --detach` did (#1263, about twenty windows in twelve
// seconds).
//
// What this file measures, from the process table and the desktop of the
// machine that runs it:
//
//   · CONSOLES: a console created for a process has its host (`conhost.exe`, or
//     `OpenConsole.exe`) as a CHILD of that process. A program started the way
//     Nodal starts a long-lived service, and every process under it, must have
//     no such child: they all share one console, hidden, that they inherit;
//   · WINDOWS: the visible top-level console windows (classes
//     `ConsoleWindowClass`, `CASCADIA_HOSTING_WINDOW_CLASS`) that appear during
//     the start. Read only where the session has a desktop; the reading says
//     whether it had one, so a zero on a machine without one is not taken for
//     proof.
//
// The program started is a stand-in, not Postgres: the embedded Postgres does
// not start on the hosted Windows runner (#1260). It starts console programs the
// way the postmaster starts its backends: a plain CreateProcess, with no console
// flag and no window flag (libuv with neither `detached` nor `windowsHide`).
//
// This file OPENS WINDOWS on the machine that runs it while the defect is there.
// It runs only where the job declares it (`NODAL_CONSOLE_PROBE=1`, set by the
// `console-windows` job of `ci-windows.yml`), never on a developer machine.

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import {
  armDetachedPostgresSpawn,
  importEmbeddedPostgresBinaries,
} from '../lib/embedded-postgres-module.ts';
import { spawnWiring } from '../lib/processes.ts';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';

const PROBE = process.env['NODAL_CONSOLE_PROBE'] === '1';
const ON_WINDOWS = process.platform === 'win32';

const childProcess = createRequire(import.meta.url)('node:child_process') as {
  spawn: (...args: unknown[]) => ChildProcess;
};
const realSpawn = childProcess.spawn;

/** The stand-in: three console programs started with no console or window flag. */
const STAND_IN = `
const { spawn } = require('node:child_process');
for (let i = 0; i < 3; i++) {
  spawn('cmd.exe', ['/d', '/c', 'ping -n 120 127.0.0.1 >NUL'], { stdio: 'ignore' });
}
console.log('STAND-IN READY');
setInterval(() => {}, 1000);
`;

interface Proc {
  pid: number;
  ppid: number;
  name: string;
}
interface Win {
  hwnd: string;
  pid: number;
  cls: string;
  title: string;
}
interface Reading {
  procs: Proc[];
  windows: Win[];
  sessionId: number;
}

const READ = `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class NodalWin {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static List<string> Visible() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        uint pid; GetWindowThreadProcessId(h, out pid);
        var c = new StringBuilder(256); GetClassName(h, c, 256);
        var t = new StringBuilder(256); GetWindowText(h, t, 256);
        r.Add(h.ToInt64() + "\\t" + pid + "\\t" + c + "\\t" + t);
      }
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
'@
$procs = Get-CimInstance Win32_Process | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name } }
$wins = [NodalWin]::Visible() | ForEach-Object { $f = $_ -split "\\t", 4; @{ hwnd = $f[0]; pid = [int]$f[1]; cls = $f[2]; title = $f[3] } }
@{ procs = @($procs); windows = @($wins); sessionId = (Get-Process -Id $PID).SessionId } | ConvertTo-Json -Depth 4 -Compress
`;

async function read(): Promise<Reading> {
  const r = await runWindowsPowerShell(READ, 60_000);
  if (r.exitCode !== 0 || r.timedOut) {
    throw new Error(
      `CONSOLE_PROBE_UNREADABLE: the process table and windows could not be read (exit ${String(
        r.exitCode,
      )}, timed out: ${String(r.timedOut)}): ${r.stderr.slice(0, 2000)}`,
    );
  }
  return JSON.parse(r.stdout) as Reading;
}

/** `root` and every process under it, by parent pid. */
function treeOf(procs: Proc[], root: number): Set<number> {
  const tree = new Set<number>([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (!tree.has(p.pid) && tree.has(p.ppid) && p.pid !== p.ppid) {
        tree.add(p.pid);
        grew = true;
      }
    }
  }
  return tree;
}

const CONSOLE_HOSTS = new Set(['conhost.exe', 'openconsole.exe']);
const CONSOLE_WINDOW_CLASSES = new Set(['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS']);

/**
 * What a start did to the desktop: the consoles created for processes at or
 * under `root` (named by the process they were created for), and the visible
 * console windows that were not there before.
 */
function consolesUnder(before: Reading, after: Reading, root: number) {
  const tree = treeOf(after.procs, root);
  const byPid = new Map(after.procs.map((p) => [p.pid, p]));
  const consoles = after.procs
    .filter((p) => CONSOLE_HOSTS.has(p.name.toLowerCase()) && tree.has(p.ppid))
    .map((p) => `${p.name} (pid ${p.pid}) for ${byPid.get(p.ppid)?.name ?? '?'} (pid ${p.ppid})`);
  const seen = new Set(before.windows.map((w) => w.hwnd));
  const newWindows = after.windows
    .filter((w) => !seen.has(w.hwnd) && CONSOLE_WINDOW_CLASSES.has(w.cls))
    .map((w) => `${w.cls} "${w.title}" (pid ${w.pid})`);
  return {
    consoles,
    newWindows,
    desktop: `session ${after.sessionId}, ${after.windows.length} visible top-level windows`,
    tree: [...tree].map((pid) => `${byPid.get(pid)?.name ?? '?'}:${pid}`),
  };
}

const started: number[] = [];
const dirs: string[] = [];

afterEach(async () => {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
  for (const pid of started.splice(0)) {
    await execa('taskkill', ['/PID', String(pid), '/T', '/F'], { reject: false });
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'nodal-console-probe-'));
  dirs.push(d);
  writeFileSync(join(d, 'stand-in.cjs'), STAND_IN);
  return d;
}

async function until(what: string, ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`CONSOLE_PROBE_TIMEOUT: ${what} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.runIf(PROBE && !ON_WINDOWS)('console probe declared off Windows', () => {
  it('fails: NODAL_CONSOLE_PROBE is a Windows measurement', () => {
    throw new Error('NODAL_CONSOLE_PROBE=1 on a system that is not Windows');
  });
});

describe.runIf(PROBE && ON_WINDOWS)(
  'a service started to outlive its launcher gives no program a console of its own (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    it('the embedded Postgres started detached: what it starts shares one hidden console', async () => {
      const dir = scratch();
      const postgres = (await importEmbeddedPostgresBinaries())?.postgres;
      expect(typeof postgres).toBe('string');
      // Under the detached start, at the spawn the package makes: what the
      // start does to the options is applied as it is, and the stand-in runs
      // in place of the postmaster with exactly those options.
      let standIn: ChildProcess | undefined;
      childProcess.spawn = (...args: unknown[]) => {
        const options = (Array.isArray(args[1]) ? args[2] : args[1]) as Record<string, unknown>;
        standIn = realSpawn(process.execPath, [join(dir, 'stand-in.cjs')], options);
        return standIn;
      };
      syncBuiltinESMExports();
      const before = await read();
      const arm = await armDetachedPostgresSpawn();
      // The package's own call (embedded-postgres dist/index.js `start`).
      childProcess.spawn(postgres, ['-D', join(dir, 'data'), '-p', '5999'], {
        env: { ...process.env },
      });
      expect(arm.matched()).toBe(true);
      if (standIn?.pid === undefined) throw new Error('the stand-in did not start');
      started.push(standIn.pid);
      let out = '';
      standIn.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      await until('the stand-in says it is ready', () => out.includes('STAND-IN READY'), 20_000);
      await new Promise((r) => setTimeout(r, 2_000));
      const seen = consolesUnder(before, await read(), standIn.pid);
      console.log(`[console probe] postgres path: ${JSON.stringify(seen)}`);
      expect(seen.consoles).toEqual([]);
      expect(seen.newWindows).toEqual([]);
    });

    it('the runner and the web started detached: what they start shares one hidden console, and their output reaches their log', async () => {
      const dir = scratch();
      const log = join(dir, 'service.log');
      writeFileSync(log, '--- header ---\n');
      // A `.cmd` launcher, as the dev layout's `tsx.CMD` / `next.CMD`.
      const shim = join(dir, 'service.cmd');
      writeFileSync(shim, `@"${process.execPath}" "${join(dir, 'stand-in.cjs')}" %*\r\n`);
      const before = await read();
      // The options `spawnRunner` / `spawnWeb` give a detached service.
      const child = execa(shim, [], {
        ...spawnWiring(log, true),
        windowsHide: true,
        reject: false,
        shell: true,
      });
      child.unref();
      if (child.pid === undefined) throw new Error('the service did not start');
      started.push(child.pid);
      await until(
        'the service is running',
        () => readFileSync(log, 'utf8').includes('STAND-IN READY'),
        15_000,
      ).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2_000));
      const seen = consolesUnder(before, await read(), child.pid);
      const logged = readFileSync(log, 'utf8');
      console.log(
        `[console probe] runner/web path: ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
      );
      expect(seen.consoles).toEqual([]);
      expect(seen.newWindows).toEqual([]);
      expect(logged).toContain('STAND-IN READY');
    });
  },
);
