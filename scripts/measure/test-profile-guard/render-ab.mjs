// render-ab.mjs — MEASURE ONLY (branch measure/test-profile-guard, never
// merged), in the render-ab-windows job.
//
// THE QUESTION. packages/page-render/src/tests/render.test.ts, case "after a
// time-out", went red twice under Windows, both times in a measure of the test
// guard. Does the guard make it more likely, or is it the machine alone?
//
// HOW. The same file, on the same machine, played RENDER_AB_PAIRS times WITH
// the guard (the package's own config, as the lots run it) and as many times
// WITHOUT it (render-noguard.config.ts: main's base config), in alternation,
// the order flipped every pair (with/without, then without/with) so that a
// machine getting slower or faster weighs on both. For each pass: the duration
// and verdict of the case, the file's verdict, the guard's removal lines. While
// each pass runs, a sampler lists the renderer's processes once a second
// (Get-CimInstance, the same query as the test's own `processesWith`): a pass
// that goes over the case's bound prints, for every renderer profile, which
// processes carried it (pid, parent, `--type=`) and from when to when.
//
// Nothing of the product nor of render.test.ts is changed. Every pass is
// bounded (RENDER_AB_PASS_MINUTES; past it the pass's process tree is stopped
// by its pid) and no pass starts once the budget (RENDER_AB_BUDGET_MINUTES)
// could be overrun: the line says how many pairs were played. Always exits 0:
// the lines say what happened.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const say = (line) => console.log(`MEASURE render-ab ${line}`);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const NOGUARD = fileURLToPath(new URL('./render-noguard.config.ts', import.meta.url));
const OUT = join(process.env['RUNNER_TEMP'] ?? tmpdir(), 'measure-render-ab');
const PAIRS = Number(process.env['RENDER_AB_PAIRS'] ?? '8');
const PASS_MS = Number(process.env['RENDER_AB_PASS_MINUTES'] ?? '5') * 60_000;
const BUDGET_MS = Number(process.env['RENDER_AB_BUDGET_MINUTES'] ?? '50') * 60_000;
// render.test.ts: TIMEOUT_DELAY_MS + SLOW_MACHINE_MARGIN_MS.
const CASE_BOUND_MS = 4_000 + 30_000;
const CASE = 'after a time-out';

function sampler() {
  const script = join(OUT, 'sampler.ps1');
  writeFileSync(
    script,
    [
      'while ($true) {',
      '  $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
      `  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='chrome-headless-shell.exe' OR Name='chrome_crashpad_handler.exe'") {`,
      '    [Console]::Out.WriteLine("$t`t$($p.ProcessId)`t$($p.ParentProcessId)`t$($p.Name)`t$($p.CommandLine)")',
      '  }',
      '  [Console]::Out.WriteLine("$t`tTICK")',
      '  [Console]::Out.Flush()',
      '  Start-Sleep -Milliseconds 1000',
      '}',
    ].join('\r\n'),
  );
  const lines = [];
  let rest = '';
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
  );
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const all = rest + chunk;
    const parts = all.split(/\r?\n/);
    rest = parts.pop() ?? '';
    lines.push(...parts.filter((l) => l !== ''));
  });
  return { child, lines };
}

function stopTree(pid) {
  return new Promise((resolve) => {
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    k.on('close', () => resolve());
    k.on('error', () => resolve());
  });
}

/** The renderer profile a process carries: its user data dir, or its crashpad database. */
function profileOf(name, cmd) {
  const m =
    /--user-data-dir=("?)([^"]+?)\1(?:\s|$)/.exec(cmd) ??
    /--database=("?)([^"]+?)\1(?:\s|$)/.exec(cmd);
  const dir = m ? m[2] : '<none>';
  return name === 'chrome_crashpad_handler.exe' ? `crashpad ${dir}` : dir;
}

function timeline(lines, started) {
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

function runPass(mode, index) {
  const report = join(OUT, `pass-${index}-${mode}.json`);
  const args = [
    'pnpm',
    '--filter',
    '@nodal-agents/page-render',
    'exec',
    'vitest',
    'run',
    'src/tests/render.test.ts',
    ...(mode === 'without' ? ['--config', `"${NOGUARD}"`] : []),
    '--reporter=verbose',
    '--reporter=json',
    `--outputFile.json="${report}"`,
  ];
  return new Promise((resolve) => {
    const s = sampler();
    const started = Date.now();
    let output = '';
    let timedOut = false;
    const child = spawn(args.join(' '), {
      cwd: ROOT,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...(mode === 'with' ? { NODAL_MEASURE_PROFILE: '1' } : {}) },
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        output += chunk;
      });
    }
    const bound = setTimeout(() => {
      timedOut = true;
      void stopTree(child.pid);
    }, PASS_MS);
    child.on('close', async (code) => {
      clearTimeout(bound);
      const durationMs = Date.now() - started;
      // One more second of samples: what outlives the file.
      await new Promise((r) => setTimeout(r, 1_500));
      await stopTree(s.child.pid);
      resolve({
        mode,
        index,
        code,
        timedOut,
        durationMs,
        output,
        report,
        started,
        samples: s.lines,
      });
    });
    child.on('error', (err) => {
      output += `\nspawn error: ${String(err)}`;
    });
  });
}

function readCase(report) {
  if (!existsSync(report)) return { status: 'no report', duration: null, failure: '' };
  try {
    const json = JSON.parse(readFileSync(report, 'utf8'));
    for (const file of json.testResults ?? []) {
      for (const a of file.assertionResults ?? []) {
        if (String(a.title).includes(CASE)) {
          return {
            status: a.status,
            duration: typeof a.duration === 'number' ? Math.round(a.duration) : null,
            failure: String((a.failureMessages ?? [])[0] ?? '').split('\n')[0],
          };
        }
      }
    }
    return { status: 'case not in the report', duration: null, failure: '' };
  } catch (err) {
    return { status: `report unreadable: ${String(err)}`, duration: null, failure: '' };
  }
}

function median(values) {
  if (values.length === 0) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}

mkdirSync(OUT, { recursive: true });
say(
  `pairs planned ${PAIRS}, pass bound ${PASS_MS / 60_000} min, budget ${BUDGET_MS / 60_000} min, case bound ${CASE_BOUND_MS} ms`,
);
say(`runner tmpdir ${tmpdir()}, home ${homedir()}`);
const t0 = Date.now();
const results = { with: [], without: [] };
let played = 0;
let stoppedEarly = false;
for (let pair = 1; pair <= PAIRS && !stoppedEarly; pair += 1) {
  const order = pair % 2 === 1 ? ['with', 'without'] : ['without', 'with'];
  for (const mode of order) {
    if (Date.now() - t0 + PASS_MS > BUDGET_MS) {
      stoppedEarly = true;
      break;
    }
    const index = played + 1;
    const r = await runPass(mode, index);
    played = index;
    const c = readCase(r.report);
    const removalLines = r.output
      .split(/\r?\n/)
      .filter((l) => /TEST_PROFILE_NOT_REMOVED|TEST_RUN_NOT_REMOVED|MEASURE-PROFILE/.test(l));
    const notRemoved = removalLines.filter((l) => /_NOT_REMOVED/.test(l)).length;
    const leftovers = readdirSync(tmpdir()).filter((n) => n.startsWith('nodal-page-render-'));
    const over = r.timedOut || c.status !== 'passed' || (c.duration ?? 0) > CASE_BOUND_MS;
    console.log(`::group::pass ${index} (pair ${pair}, ${mode} the guard) output`);
    process.stdout.write(r.output);
    console.log('::endgroup::');
    say(
      `pass ${index} pair ${pair} ${mode} the guard: file exit ${r.code}${r.timedOut ? ' (TIMED OUT, tree stopped)' : ''} in ${r.durationMs} ms; case "${CASE}" ${c.status} in ${c.duration ?? '?'} ms${c.failure ? ` (${c.failure})` : ''}; guard lines ${removalLines.length}, of them NOT_REMOVED ${notRemoved}; nodal-page-render-* left in the runner tmpdir ${leftovers.length}`,
    );
    for (const l of removalLines) say(`pass ${index} guard: ${l.trim()}`);
    const tl = timeline(r.samples, r.started);
    say(
      `pass ${index} sampler: ${tl.ticks} samples, ${tl.byProfile.size} renderer profile(s) seen`,
    );
    if (over) {
      for (const [profile, e] of tl.byProfile) {
        say(
          `pass ${index} profile ${profile}: seen from ${e.first.toFixed(1)} s to ${e.last.toFixed(1)} s after the file's start`,
        );
        for (const [pid, p] of e.pids) {
          say(
            `pass ${index}   pid ${pid} parent ${p.ppid} --type=${p.type} from ${p.first.toFixed(1)} s to ${p.last.toFixed(1)} s`,
          );
        }
      }
    }
    results[mode].push({
      index,
      ...c,
      fileExit: r.code,
      timedOut: r.timedOut,
      notRemoved,
    });
  }
}
say(
  `${played} pass(es) played${stoppedEarly ? ', stopped by the budget before the planned pairs' : ', every planned pair'} in ${Math.round((Date.now() - t0) / 1000)} s`,
);

const stats = {};
for (const mode of ['with', 'without']) {
  const rs = results[mode];
  const durations = rs.map((r) => r.duration).filter((d) => typeof d === 'number');
  const red = rs.filter((r) => r.status !== 'passed').length;
  const over = rs.filter((r) => (r.duration ?? 0) > CASE_BOUND_MS).length;
  stats[mode] = { n: rs.length, red, over, median: median(durations) };
  say(
    `${mode} the guard: ${rs.length} pass(es), case red ${red}, over ${CASE_BOUND_MS} ms ${over}, files red ${rs.filter((r) => r.fileExit !== 0).length}, NOT_REMOVED lines ${rs.reduce((n, r) => n + r.notRemoved, 0)}; durations (ms, sorted) ${[...durations].sort((a, b) => a - b).join(' ') || 'none'}; min ${durations.length ? Math.min(...durations) : '?'} median ${stats[mode].median ?? '?'} max ${durations.length ? Math.max(...durations) : '?'}`,
  );
}
// THE RULE of the line: the two are EQUAL when both have passes, the same
// number of red cases, and medians within max(1000 ms, 25 % of the smaller).
const a = stats.with;
const b = stats.without;
const close =
  a.median !== null &&
  b.median !== null &&
  Math.abs(a.median - b.median) <= Math.max(1_000, 0.25 * Math.min(a.median, b.median));
const equal = a.n > 0 && b.n > 0 && a.red === b.red && close;
say(
  `with vs without: red ${a.red} vs ${b.red}, median ${a.median ?? '?'} vs ${b.median ?? '?'} ms; expected EQUAL (same reds, medians within max(1000 ms, 25 %)): ${equal ? 'AS EXPECTED' : 'NOT AS EXPECTED'}`,
);
process.exit(0);
