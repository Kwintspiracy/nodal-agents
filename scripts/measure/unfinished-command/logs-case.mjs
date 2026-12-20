#!/usr/bin/env node
// logs-case.mjs — ONLY on the measure/unfinished-command branch, never merged
// (#1281). Runs the `logs <service>` follow case of unfinished-command.test.ts
// alone, `repeats` times, each in its own vitest run, and prints for each run
// its state and, when it failed, the first lines of its failure. Ends with one
// TALLY line. Always exits 0: a measure, never a verdict.
//
//   node scripts/measure/unfinished-command/logs-case.mjs <label> <repeats>
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [label = 'unlabelled', repeatsArg = '1'] = process.argv.slice(2);
const repeats = Math.max(1, Number(repeatsArg) || 1);
const out = mkdtempSync(join(tmpdir(), 'measure-logs-case-'));
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const tally = {};
const count = (status) => (tally[status] = (tally[status] ?? 0) + 1);

try {
  for (let i = 1; i <= repeats; i++) {
    const report = join(out, `${label}-${i}.json`);
    const args = [
      '--filter',
      'nodal-agents',
      'exec',
      'vitest',
      'run',
      'src/tests/unfinished-command.test.ts',
      '-t',
      '"following its file"',
      '--maxWorkers=1',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${report}`,
    ];
    const started = Date.now();
    const r = spawnSync('pnpm', args, {
      shell: true,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    const seconds = Math.round((Date.now() - started) / 1000);
    if (!existsSync(report)) {
      count('no-report');
      console.log(
        `=== [${label}] run ${i}/${repeats} · exit ${r.status} · ${seconds} s · NO REPORT`,
      );
      const text = strip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
      console.log(text.split(/\r?\n/).slice(-30).join('\n'));
      continue;
    }
    const json = JSON.parse(readFileSync(report, 'utf8'));
    const ran = (json.testResults ?? [])
      .flatMap((f) => f.assertionResults ?? [])
      .filter((a) => a.status !== 'skipped' && a.status !== 'pending');
    if (ran.length !== 1) {
      count(`ran-${ran.length}`);
      console.log(
        `=== [${label}] run ${i}/${repeats} · exit ${r.status} · ${seconds} s · ${ran.length} case(s) ran`,
      );
      continue;
    }
    const [a] = ran;
    count(a.status);
    console.log(
      `=== [${label}] run ${i}/${repeats} · exit ${r.status} · ${seconds} s · ` +
        `${a.status.toUpperCase()} in ${Math.round(a.duration ?? 0)} ms`,
    );
    if (a.status === 'failed') {
      for (const m of a.failureMessages ?? [])
        console.log(`          ${String(m).split('\n').slice(0, 12).join(' | ').slice(0, 2000)}`);
    }
  }
  const states = Object.entries(tally)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  console.log(
    `\nTALLY [${label}] ${states} :: logs <service> following its file, over ${repeats} run(s)`,
  );
} catch (err) {
  console.log(`measure script error: ${err instanceof Error ? err.stack : String(err)}`);
}
process.exit(0);
