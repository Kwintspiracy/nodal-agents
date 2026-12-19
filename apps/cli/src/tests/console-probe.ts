// console-probe.ts — what a start did to the consoles and the desktop of the
// Windows machine that runs it (#1263). Shared by the files the
// `console-windows` job of `ci-windows.yml` runs; never run on a developer
// machine. Those files open console windows on the desktop: their cases run
// only under `NODAL_CONSOLE_PROBE=1` AND in GitHub Actions
// (`GITHUB_ACTIONS=true`), never on a variable alone that a contributor or an
// agent could set; otherwise they are skipped, the reason in the title.
//
//   · CONSOLES: a console created for a process has its host (`conhost.exe`, or
//     `OpenConsole.exe`) as a CHILD of that process;
//   · WINDOWS: the visible top-level console windows (classes
//     `ConsoleWindowClass`, `CASCADIA_HOSTING_WINDOW_CLASS`) that appear during
//     a start. The reading says whether the session had a desktop, so a zero on
//     a machine without one is not taken for proof.

import { spawn } from 'node:child_process';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';

const SCRIPT_VAR = 'NODAL_CONSOLE_SCRIPT';
const SPEC_VAR = 'NODAL_CONSOLE_SPEC';

/**
 * Runs `script` (CommonJS) with node in a console of its own, minimised, as a
 * person's terminal would: `cmd /c start`. The script and `spec` reach it
 * through the ENVIRONMENT, which `start` hands down and nothing parses as a
 * command; the script begins with `READ_SPEC`, which takes both out again so
 * that its own children do not inherit them.
 *
 * The command line holds fixed text and node's own path, nothing else. The
 * first measurement passed the CLI folder there, quoted: it ends with `\`,
 * `\"` is read as a quote kept inside the argument, so the folder swallowed
 * the arguments after it and the wrapper's spawn got a folder that does not
 * exist (run 50440366480). Node's path is refused here when `cmd` could
 * read it as anything but a name.
 */
export function startInItsOwnConsole(
  title: string,
  script: string,
  spec: unknown,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const node = process.execPath;
  // Inside quotes cmd still expands `%NAME%` (and `!NAME!` with delayed
  // expansion on), and a `"` ends the quoted name.
  if (/["%!]/.test(node) || node.endsWith('\\')) {
    throw new Error(`CONSOLE_PROBE_NODE_PATH: cmd would not read node's path as a name: ${node}`);
  }
  spawn(
    env['ComSpec'] ?? 'cmd.exe',
    ['/d', '/s', '/c', `"start "${title}" /min "${node}" -e "eval(process.env.${SCRIPT_VAR})""`],
    {
      env: { ...env, [SCRIPT_VAR]: script, [SPEC_VAR]: JSON.stringify(spec) },
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  );
}

/** The first lines of a wrapper script: `spec`, taken out of the environment. */
export const READ_SPEC =
  `const spec = JSON.parse(process.env.${SPEC_VAR});\n` +
  `delete process.env.${SPEC_VAR};\n` +
  `delete process.env.${SCRIPT_VAR};\n`;

export const PROBE = process.env['NODAL_CONSOLE_PROBE'] === '1';
export const IN_CI = process.env['GITHUB_ACTIONS'] === 'true';
/** The cases that open console windows run only when both hold. */
export const OPENS_WINDOWS_ALLOWED = PROBE && IN_CI;
export const OPENS_WINDOWS_SKIPPED =
  'skipped: these cases open console windows on the desktop, and run only in CI ' +
  '(NODAL_CONSOLE_PROBE=1 and GITHUB_ACTIONS=true)';
export const ON_WINDOWS = process.platform === 'win32';

export interface Proc {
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
$procs = Get-CimInstance Win32_Process | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name } }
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

/** `root` and every process under it, by parent pid. */
export function treeOf(procs: Proc[], root: number): Set<number> {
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
 * console windows that were not there before, wherever they come from.
 */
export function consolesUnder(before: Reading, after: Reading, root: number) {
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
