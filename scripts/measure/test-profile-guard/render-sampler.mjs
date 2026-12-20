// render-sampler.mjs — MEASURE ONLY (branch measure/test-profile-guard, never
// merged). Lists the page renderer's processes once a second, under Windows,
// with the query render.test.ts's own `processesWith` makes (Get-CimInstance),
// plus the renderer's crashpad handler: for each, its pid, its parent, its
// `--type=` and the renderer profile it carries. Used by render-ab.mjs around
// each pass and by run-lot.mjs around the packages-2 lot.
//
// Stopped by its pid (`stop()`, taskkill /T on the sampler's own pid). If the
// process that started it is gone first (a step cut by its bound kills that
// process, not always its children), the sampler sees it within a second and
// exits on its own, and never outlives MAX_MINUTES either.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SCRIPT = [
  'param([int]$Parent, [int]$MaxMinutes)',
  '$clock = [Diagnostics.Stopwatch]::StartNew()',
  'while ($true) {',
  '  if (-not (Get-Process -Id $Parent -ErrorAction SilentlyContinue)) { exit 0 }',
  '  if ($clock.Elapsed.TotalMinutes -gt $MaxMinutes) { exit 0 }',
  '  $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  `  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='chrome-headless-shell.exe' OR Name='chrome_crashpad_handler.exe'") {`,
  '    [Console]::Out.WriteLine("$t`t$($p.ProcessId)`t$($p.ParentProcessId)`t$($p.Name)`t$($p.CommandLine)")',
  '  }',
  '  [Console]::Out.WriteLine("$t`tTICK")',
  '  [Console]::Out.Flush()',
  '  Start-Sleep -Milliseconds 1000',
  '}',
].join('\r\n');

/** Stops `pid` and its tree, by its pid. Resolves whatever happens. */
export function stopTree(pid) {
  return new Promise((resolve) => {
    if (pid === undefined) return resolve();
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    k.on('close', () => resolve());
    k.on('error', () => resolve());
  });
}

/** Starts the sampler (Windows only; elsewhere `null`). `lines` fills while it runs. */
export function startSampler(dir, maxMinutes) {
  if (process.platform !== 'win32') return null;
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'render-sampler.ps1');
  writeFileSync(script, SCRIPT);
  const lines = [];
  let rest = '';
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-Parent',
      String(process.pid),
      '-MaxMinutes',
      String(maxMinutes),
    ],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
  );
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const parts = (rest + chunk).split(/\r?\n/);
    rest = parts.pop() ?? '';
    lines.push(...parts.filter((l) => l !== ''));
  });
  child.on('error', () => {});
  return { lines, stop: () => stopTree(child.pid) };
}

/** The renderer profile a process carries: its user data dir, or its crashpad database. */
export function profileOf(name, cmd) {
  const m =
    /--user-data-dir=("?)([^"]+?)\1(?:\s|$)/.exec(cmd) ??
    /--database=("?)([^"]+?)\1(?:\s|$)/.exec(cmd);
  const dir = m ? m[2] : '<none>';
  return name === 'chrome_crashpad_handler.exe' ? `crashpad ${dir}` : dir;
}

/** For each profile seen: from when to when (s after `started`), and each pid. */
export function timeline(lines, started) {
  const byProfile = new Map();
  let ticks = 0;
  for (const line of lines) {
    const [t, pid, ppid, name, ...cmdParts] = line.split('\t');
    if (pid === 'TICK') {
      ticks += 1;
      continue;
    }
    const cmd = cmdParts.join('\t');
    const at = (Number(t) - started) / 1000;
    const key = profileOf(name, cmd);
    const type =
      /--type=(\S+)/.exec(cmd)?.[1] ??
      (name === 'chrome_crashpad_handler.exe' ? 'crashpad' : 'browser');
    const entry = byProfile.get(key) ?? { first: at, last: at, pids: new Map() };
    entry.first = Math.min(entry.first, at);
    entry.last = Math.max(entry.last, at);
    const p = entry.pids.get(pid) ?? { ppid, type, first: at, last: at };
    p.last = at;
    entry.pids.set(pid, p);
    byProfile.set(key, entry);
  }
  return { ticks, byProfile };
}

/** One line per profile and one per pid, through `say`, prefixed by `prefix`. */
export function printProfiles(say, prefix, tl, origin) {
  for (const [profile, e] of tl.byProfile) {
    say(
      `${prefix} profile ${profile}: seen from ${e.first.toFixed(1)} s to ${e.last.toFixed(1)} s after ${origin}`,
    );
    for (const [pid, p] of e.pids) {
      say(
        `${prefix}   pid ${pid} parent ${p.ppid} --type=${p.type} from ${p.first.toFixed(1)} s to ${p.last.toFixed(1)} s`,
      );
    }
  }
}
