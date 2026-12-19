// console-probe.ts — what a start did to the consoles and the desktop of the
// Windows machine that runs it (#1274). Used by console-window-windows.test.ts,
// which runs only where a CI job declares it (`NODAL_CONSOLE_PROBE=1`),
// never on a developer machine.
//
//   · CONSOLES: a console created for a process has its host (`conhost.exe`, or
//     `OpenConsole.exe`) as a CHILD of that process;
//   · WINDOWS: the visible top-level console windows (classes
//     `ConsoleWindowClass`, `CASCADIA_HOSTING_WINDOW_CLASS`) that appear during
//     a start. The reading says whether the session had a desktop, so a zero on
//     a machine without one is not taken for proof.

import { descendantsOf } from '@nodal-agents/shared/process-tree';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';

export const PROBE = process.env['NODAL_CONSOLE_PROBE'] === '1';
export const ON_WINDOWS = process.platform === 'win32';

export interface Proc {
  pid: number;
  ppid: number;
  /** CreationDate in .NET ticks, as a string: eighteen digits do not fit a JSON number. */
  startedAt: string;
  name: string;
}
interface Win {
  hwnd: string;
  pid: number;
  cls: string;
  title: string;
}
export interface Reading {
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
$procs = Get-CimInstance Win32_Process | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; startedAt = [string]$_.CreationDate.Ticks; name = [string]$_.Name } }
$wins = [NodalWin]::Visible() | ForEach-Object { $f = $_ -split "\\t", 4; @{ hwnd = $f[0]; pid = [int]$f[1]; cls = $f[2]; title = $f[3] } }
@{ procs = @($procs); windows = @($wins); sessionId = (Get-Process -Id $PID).SessionId } | ConvertTo-Json -Depth 4 -Compress
`;

/** The process table and the visible windows, now. */
export async function read(): Promise<Reading> {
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

/**
 * The processes under `root`, by the product's one parentage rule
 * (`@nodal-agents/shared/process-tree`, #844): a parent pid alone adopts the
 * processes an earlier holder of the number created (on a GitHub runner,
 * csrss, winlogon, fontdrvhost and dwm under a service pid).
 */
export function descendantsIn(procs: Proc[], root: number): Proc[] {
  return descendantsOf(new Map(procs.map((p) => [p.pid, p])), root);
}

/** `root` and every process under it. */
export function treeOf(procs: Proc[], root: number): Set<number> {
  return new Set<number>([root, ...descendantsIn(procs, root).map((p) => p.pid)]);
}

/** The processes `parent` itself created, by the same rule. */
export function childrenOf(procs: Proc[], parent: number): Proc[] {
  return descendantsIn(procs, parent).filter((p) => p.ppid === parent);
}

const CONSOLE_HOSTS = new Set(['conhost.exe', 'openconsole.exe']);
const CONSOLE_WINDOW_CLASSES = new Set(['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS']);

/**
 * What a start did to the desktop: the consoles created for processes at or
 * under `root` (named by the process they were created for), and the visible
 * console windows that were not there before, wherever they come from.
 */
export function consolesUnder(before: Reading, after: Reading, root: number) {
  const tree = treeOf(after.procs, root);
  const byPid = new Map(after.procs.map((p) => [p.pid, p]));
  // A console host is a CHILD of the process it serves, so it is in the tree.
  const consoles = descendantsIn(after.procs, root)
    .filter((p) => CONSOLE_HOSTS.has(p.name.toLowerCase()))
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

/** Progress, with the time it took: a slow reading is said, not guessed. */
const t0 = Date.now();
export function step(what: string): void {
  console.log(`[console probe] +${Date.now() - t0} ms ${what}`);
}

export async function until(what: string, ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`CONSOLE_PROBE_TIMEOUT: ${what} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
