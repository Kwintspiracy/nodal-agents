// summary.mjs — MEASURE ONLY (branch measure/test-profile-guard, never merged).
//
// Prints, for one lot run by run-lot.mjs, every line that starts with
// `MEASURE <label>`:
//   - the `Test Files`, `Tests` and `Duration` lines (with the package, under
//     turbo): the durations compared with main are these;
//   - each failed file with its first error;
//   - each TEST_PROFILE_NOT_REMOVED and SANDBOX_NOT_RELEASED line;
//   - the profile removals the guard timed (NODAL_MEASURE_PROFILE), and any
//     process still naming a profile when it was removed (Linux);
//   - the lot's duration and exit code, and its share of the bound main gives
//     the same command (CI_STEP_BOUND_MINUTES): the lot runs the step's exact
//     command, so the comparison is direct;
//   - the entries of the runner's temporary directory before and after, with
//     the prefixes of the new ones;
//   - from the vitest reports (NODAL_VITEST_REPORT_DIR): files per package and
//     the slowest ones.
// Always exits 0.
//
//   node summary.mjs <label>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const label = process.argv[2] ?? 'unnamed';
const temp = process.env['RUNNER_TEMP'] ?? tmpdir();
const dir = join(temp, 'measure');
const say = (s) => console.log(`MEASURE ${label} ${s}`);

function main() {
  const recPath = join(dir, `${label}.json`);
  if (!existsSync(recPath)) {
    say('no record: the lot did not run (an earlier step failed)');
    return;
  }
  const rec = JSON.parse(readFileSync(recPath, 'utf8'));
  if (rec.error) {
    say(`not run: ${rec.error}`);
    return;
  }
  say(
    `duration ${(rec.durationMs / 1000).toFixed(1)} s, exit ${rec.exitCode}${rec.signal ? ` signal ${rec.signal}` : ''}${rec.spawnError ? ` spawn error ${rec.spawnError}` : ''}`,
  );

  const logPath = join(dir, `${label}.log`);
  const raw = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const lines = raw
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((l) => {
      const m = /^(@?[\w.-]+(?:\/[\w.-]+)?):[\w:-]+: ?(.*)$/.exec(l);
      return m ? { pkg: m[1], text: m[2] } : { pkg: '', text: l };
    });

  const bound = Number(process.env['CI_STEP_BOUND_MINUTES']);
  if (Number.isFinite(bound) && bound > 0) {
    const share = rec.durationMs / (bound * 60_000);
    say(
      `main's bound for this command: ${bound} min; the lot took ${Math.round(share * 100)} % of it${share >= 1 ? ' (OVER the bound: red on main)' : share >= 0.7 ? ' (NEAR the bound)' : ''}`,
    );
  } else {
    say("main's bound for this command: not given (CI_STEP_BOUND_MINUTES)");
  }

  // Verdict and duration lines.
  for (const { pkg, text } of lines) {
    const t = text.trim();
    if (/^Test Files\b/.test(t) || /^Tests\s/.test(t) || /^Duration\s/.test(t))
      say(`${pkg ? `${pkg}: ` : ''}${t}`);
  }

  // Failed files, each with its first error.
  const fails = new Map();
  lines.forEach(({ pkg, text }, i) => {
    const t = text.trim();
    if (!/^FAIL\s/.test(t)) return;
    const key = `${pkg ? `${pkg}: ` : ''}${t}`;
    if (fails.has(key)) return;
    let first = '';
    for (let j = i + 1; j < Math.min(lines.length, i + 80); j++) {
      const u = lines[j].text.trim();
      if (
        /^(?:[A-Z]\w*Error|Error)\b|TEST_PROFILE_NOT_REMOVED|SANDBOX_NOT_RELEASED|^Caused by/.test(
          u,
        )
      ) {
        first = u;
        break;
      }
    }
    fails.set(key, first);
  });
  say(`failed entries: ${fails.size}`);
  for (const [k, first] of [...fails].slice(0, 60))
    say(`FAIL ${k.slice(0, 240)} :: ${first.slice(0, 300)}`);

  // The guard's own words.
  const marks = new Set();
  for (const { pkg, text } of lines) {
    if (/TEST_PROFILE_NOT_REMOVED|SANDBOX_NOT_RELEASED/.test(text)) {
      marks.add(`${pkg ? `${pkg}: ` : ''}${text.trim()}`.slice(0, 400));
    }
  }
  say(`guard lines: ${marks.size}`);
  for (const m of [...marks].slice(0, 60)) say(`GUARD ${m}`);

  // Profile removals timed by the guard, and processes alive at removal.
  const removals = [];
  const alive = new Set();
  for (const { pkg, text } of lines) {
    const r = /MEASURE-PROFILE removal ms=(\d+) broker=(true|false)/.exec(text);
    if (r) removals.push({ pkg, ms: Number(r[1]), broker: r[2] === 'true' });
    if (text.includes('MEASURE-PROFILE alive'))
      alive.add(`${pkg ? `${pkg}: ` : ''}${text.trim()}`.slice(0, 400));
  }
  const stats = (xs) => {
    if (xs.length === 0) return 'none';
    const s = xs.map((x) => x.ms).sort((a, b) => a - b);
    const sum = s.reduce((a, b) => a + b, 0);
    return `n=${s.length} median=${s[Math.floor(s.length / 2)]} ms mean=${Math.round(sum / s.length)} ms max=${s[s.length - 1]} ms total=${(sum / 1000).toFixed(1)} s`;
  };
  say(`profile removals: ${stats(removals)}`);
  say(`profile removals with the broker Node in them: ${stats(removals.filter((r) => r.broker))}`);
  say(`processes naming a profile when it was removed: ${alive.size}`);
  for (const a of [...alive].slice(0, 40)) say(`ALIVE ${a}`);

  // The runner's temporary directory.
  const group = (names) => {
    const g = new Map();
    for (const n of names) {
      const p = n.replace(/[-_.][A-Za-z0-9]{6}$/, '');
      g.set(p, (g.get(p) ?? 0) + 1);
    }
    return [...g].sort((a, b) => b[1] - a[1]);
  };
  const before = new Set(rec.before ?? []);
  const added = (rec.after ?? []).filter((n) => !before.has(n));
  say(
    `temp ${rec.tmpdir}: ${rec.before?.length ?? '?'} entries before, ${rec.after?.length ?? '?'} after, ${added.length} new`,
  );
  for (const [p, n] of group(added).slice(0, 40)) say(`TEMP new ${n} x ${p}`);

  // The vitest reports of this lot.
  const reports = join(temp, 'vitest-reports');
  if (existsSync(reports)) {
    for (const f of readdirSync(reports).filter((n) => n.endsWith('.vitest-report.json'))) {
      try {
        const r = JSON.parse(readFileSync(join(reports, f), 'utf8'));
        const files = r.files ?? [];
        const failed = files.filter((x) => x.state === 'failed').length;
        say(
          `REPORT ${r.package}: ${files.length} files, ${failed} failed, ${(r.unfinished ?? []).length} unfinished, reason ${r.reason}`,
        );
        const slow = [...files]
          .sort((a, b) => b.durationMs - a.durationMs)
          .slice(0, /cli|nodal-agents/.test(r.package) ? 15 : 5);
        for (const x of slow)
          say(`REPORT ${r.package} slow ${(x.durationMs / 1000).toFixed(1)} s ${x.file}`);
      } catch (err) {
        say(`REPORT ${f} unreadable: ${String(err)}`);
      }
    }
  } else {
    say('no vitest report directory');
  }
}

try {
  main();
} catch (err) {
  say(`summary error: ${String(err)}`);
}
process.exit(0);
