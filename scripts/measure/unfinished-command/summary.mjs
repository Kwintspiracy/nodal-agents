// summary.mjs — MEASURE ONLY (branch measure/unfinished-command, never merged).
// Adapted from measure/test-profile-guard's summary.mjs, without what was its
// own (profiles, guard lines).
//
// Prints, for one lot run by run-lot.mjs, every line starting with
// `MEASURE <label>`:
//   - the `Test Files` and `Tests` lines (with the package, under turbo);
//   - each failed file with its first error;
//   - the lot's duration and exit code;
//   - from the vitest reports (NODAL_VITEST_REPORT_DIR): files per package,
//     failed and unfinished ones, and the slowest.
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

  // Verdict lines.
  for (const { pkg, text } of lines) {
    const t = text.trim();
    if (/^Test Files\b/.test(t) || /^Tests\s/.test(t)) say(`${pkg ? `${pkg}: ` : ''}${t}`);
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
      if (/^(?:[A-Z]\w*Error|Error)\b|^Caused by/.test(u)) {
        first = u;
        break;
      }
    }
    fails.set(key, first);
  });
  say(`failed entries: ${fails.size}`);
  for (const [k, first] of [...fails].slice(0, 60))
    say(`FAIL ${k.slice(0, 240)} :: ${first.slice(0, 300)}`);

  // The vitest reports of this lot.
  const reports = join(temp, 'vitest-reports');
  if (existsSync(reports)) {
    for (const f of readdirSync(reports).filter((n) => n.endsWith('.vitest-report.json'))) {
      try {
        const r = JSON.parse(readFileSync(join(reports, f), 'utf8'));
        const files = r.files ?? [];
        const failed = files.filter((x) => x.state === 'failed');
        say(
          `REPORT ${r.package}: ${files.length} files, ${failed.length} failed, ${(r.unfinished ?? []).length} unfinished, reason ${r.reason}`,
        );
        for (const x of failed) say(`REPORT ${r.package} failed ${x.file}`);
        for (const u of r.unfinished ?? []) say(`REPORT ${r.package} unfinished ${String(u)}`);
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
