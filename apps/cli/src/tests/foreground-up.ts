// foreground-up.ts — the real `nodal-agents up`, full stack, in a console of
// its own, as a person runs it in a terminal on Windows (#1263). Shared by the
// files that close that console or kill that `up` and look at what is left.
//
// The stack is the one people run: the CLI from source and the BUILT web
// (`next start`), never `next dev` (scripts/boot-stack.mjs says why). The job
// builds the web first.
//
// The console: `cmd /c start` opens a new one (`conhost.exe <command>`
// returned without running it on the hosted image, runs 50388179678 and
// 50390311886), with a wrapper in it that starts `up` sharing that console,
// as a shell does, and writes both pids. The console is closed by posting
// WM_CLOSE to its window, through a PowerShell that attaches to it: Windows
// then sends CTRL_CLOSE_EVENT to every process of the console, `up` included,
// which libuv delivers as SIGHUP (`stop-signals.ts`).
//
// Windows only, used by cases that run only under `NODAL_CONSOLE_PROBE=1` AND
// in GitHub Actions (`console-probe.ts`): it opens console windows.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';
import { READ_SPEC, startInItsOwnConsole } from './console-probe.ts';

export const cliDir = fileURLToPath(new URL('../..', import.meta.url));

// A spawn that fails leaves no pid: the wrapper says UP_ERROR with the error,
// and `upInAConsole` stops waiting on it.
const WRAPPER = `${READ_SPEC}
const { spawn } = require('node:child_process');
const { writeFileSync, appendFileSync } = require('node:fs');
const { status, cliDir, args, marks } = spec;
const mark = (w) => { if (marks) appendFileSync(marks, Date.now() + ' ' + w + '\\n'); };
let beating = null;
const beat = () => { if (beating === null) beating = setInterval(() => mark('beat'), 20); };
const up = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], { cwd: cliDir, stdio: 'inherit' });
up.on('error', (e) => { appendFileSync(status, 'UP_ERROR ' + e.message + '\\n'); process.exit(0); });
writeFileSync(status, 'WRAPPER ' + process.pid + ' UP ' + up.pid + '\\n');
// The console's close reaches this wrapper too: held, it outlives up's exit
// until Windows ends it, and can say when up exited.
// MEASUREMENT (R7): with 'marks', it beats from the close on, and stays 15 s
// after up's exit: its last beat is when Windows ended it, if it did.
for (const s of ['SIGHUP', 'SIGINT', 'SIGBREAK']) process.on(s, () => { mark('event ' + s); beat(); });
up.on('exit', (code, signal) => {
  appendFileSync(status, 'UP_EXIT ' + code + ' ' + signal + '\\nUP_EXIT_AT ' + Date.now() + '\\n');
  if (!marks) process.exit(0);
  mark('up-exit ' + code + ' ' + signal);
  beat();
  setTimeout(() => { mark('wrapper-exit'); process.exit(0); }, 15000);
});
`;

export interface Install {
  home: string;
  env: NodeJS.ProcessEnv;
  launcherLog: string;
  dataDir: string;
}

/** A fresh install home; the CLI's own variables are taken from it alone. */
export function freshInstall(): Install {
  const home = mkdtempSync(join(tmpdir(), 'nodal-fg-'));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = home;
  env['NODALAI_NO_BROWSER'] = '1';
  // A user profile of its own too: `up` declares its home in the per-user
  // registry of installs (`nodal-instances.ts`, under the profile), and that
  // registry is not this test's to write.
  mkdirSync(join(home, 'user'));
  env['USERPROFILE'] = join(home, 'user');
  env['HOME'] = join(home, 'user');
  return {
    home,
    env,
    launcherLog: join(home, 'logs', 'launcher.log'),
    dataDir: join(home, 'pg-data'),
  };
}

export function launcherLines(install: Install): string[] {
  return existsSync(install.launcherLog)
    ? readFileSync(install.launcherLog, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
    : [];
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface ConsoleUp {
  wrapperPid: number;
  up: ProcessWatch;
  status: string;
}

/**
 * `up` in a console of its own, until the launcher log says `started`.
 * Throws with what it said when it exits or does not get there in `budgetMs`.
 */
export async function upInAConsole(
  install: Install,
  budgetMs = 480_000,
  extra: Record<string, string> = {},
): Promise<ConsoleUp> {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-fg-console-'));
  const status = join(dir, 'status.txt');
  writeFileSync(status, '');
  startInItsOwnConsole(
    'nodal-fg',
    WRAPPER,
    { status, cliDir, args: ['up', '--skip-renderer-install'], ...extra },
    install.env,
  );
  const deadline = Date.now() + budgetMs;
  let pids: RegExpExecArray | null = null;
  while (Date.now() < deadline && pids === null) {
    const said = readFileSync(status, 'utf8');
    if (/UP_ERROR /.test(said)) throw new Error(`up could not be started: ${said}`);
    pids = /WRAPPER (\d+) UP (\d+)/.exec(said);
    if (pids === null) await sleep(200);
  }
  if (pids === null)
    throw new Error(`the console never started up: ${readFileSync(status, 'utf8')}`);
  const up = await watchProcess(Number(pids[2]));
  while (Date.now() < deadline) {
    if (launcherLines(install).some((l) => / started /.test(l))) {
      return { wrapperPid: Number(pids[1]), up, status };
    }
    if (!up.alive()) break;
    await sleep(500);
  }
  throw new Error(
    `up never said started (alive: ${String(up.alive())}); launcher log:\n${launcherLines(install).join('\n')}\n` +
      `status: ${readFileSync(status, 'utf8')}\n${tail(join(install.home, 'logs', 'runner.log'))}`,
  );
}

function tail(file: string, bytes = 3000): string {
  return existsSync(file) ? readFileSync(file, 'utf8').slice(-bytes) : `(${file}: none)`;
}

/**
 * Close the console of `pid` the way a person closes the terminal window:
 * WM_CLOSE to its window. Returns the instant the message was posted.
 *
 * The closer attaches to that console only to learn its window, and LEAVES it
 * (`FreeConsole`) before posting: Windows sends the close to every process
 * attached to the console, and a closer still attached died of it with
 * STATUS_CONTROL_C_EXIT (0xC000013A) before it could say the message had gone
 * (run 50450355526). It answers through its pipes, which do not depend on a
 * console.
 */
export async function closeConsoleOf(pid: number): Promise<number> {
  const script = `
$sig = @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
'@
Add-Type -MemberDefinition $sig -Name NodalClose -Namespace Probe | Out-Null
[Probe.NodalClose]::FreeConsole() | Out-Null
if (-not [Probe.NodalClose]::AttachConsole(${pid})) { 'ATTACH_FAILED ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error(); exit 3 }
[Probe.NodalClose]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
$h = [Probe.NodalClose]::GetConsoleWindow()
if ($h -eq [IntPtr]::Zero) { 'NO_WINDOW'; exit 4 }
if (-not [Probe.NodalClose]::FreeConsole()) { 'DETACH_FAILED ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error(); exit 5 }
'POSTED ' + [Probe.NodalClose]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) + ' ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
`;
  const r = await runWindowsPowerShell(script, 60_000);
  const posted = /POSTED True (\d+)/.exec(r.stdout);
  if (r.exitCode !== 0 || posted === null) {
    throw new Error(
      `the console of ${pid} could not be closed: exit ${String(r.exitCode)} ${r.stdout} ${r.stderr}`,
    );
  }
  return Number(posted[1]);
}

/** Wait until `check` holds or `ms` has passed; true when it held. */
export async function within(ms: number, check: () => boolean): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}
