#!/usr/bin/env node
// cases.mjs — ONLY on the measure/unfinished-command branch, never
// merged (#1281). Runs the tests of the fix `repeats` times, as the product
// stands in the working tree, and prints for each run: vitest's `Test Files`
// and `Tests` lines, every test with its state, and the `[measure]` lines the
// held-step cases print (what `up` said, its exit code, `down`'s). Always
// exits 0: a measure, never a verdict.
//
//   node scripts/measure/unfinished-command/cases.mjs <label> <repeats>
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [label = 'unlabelled', repeatsArg = '1'] = process.argv.slice(2);
const repeats = Math.max(1, Number(repeatsArg) || 1);
const out = mkdtempSync(join(tmpdir(), 'measure-unfinished-'));

const suites = [
  { pkg: '@nodal-agents/db', args: ['src/tests/connection-end.test.ts'] },
  { pkg: 'nodal-agents', args: ['src/tests/unfinished-command.test.ts'] },
  {
    pkg: 'nodal-agents',
    args: ['src/tests/postgres-password.pg.test.ts', '-t', 'while the start waits in its'],
  },
];

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
/** Per test title, how many runs ended in each state: printed at the end. */
const tally = new Map();
const count = (title, status) => {
  const t = tally.get(title) ?? {};
  t[status] = (t[status] ?? 0) + 1;
  tally.set(title, t);
};

try {
  for (let i = 1; i <= repeats; i++) {
    for (const [n, suite] of suites.entries()) {
      const report = join(out, `${label}-${i}-${n}.json`);
      const args = [
        '--filter',
        suite.pkg,
        'exec',
        'vitest',
        'run',
        ...suite.args.map((a) => (a.includes(' ') ? `"${a}"` : a)),
        '--maxWorkers=1',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${report}`,
      ];
      const started = Date.now();
      const r = spawnSync('pnpm', args, {
        shell: true,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, NODAL_REAL_POSTGRES: '1' },
      });
      const text = strip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
      console.log(
        `\n=== [${label}] run ${i}/${repeats} · ${suite.pkg} ${suite.args.join(' ')} · ` +
          `exit ${r.status} · ${Math.round((Date.now() - started) / 1000)} s`,
      );
      for (const line of text.split(/\r?\n/)) {
        if (/^\s*(Test Files|Tests)\s/.test(line) || line.includes('[measure]')) console.log(line);
      }
      if (existsSync(report)) {
        const json = JSON.parse(readFileSync(report, 'utf8'));
        for (const file of json.testResults ?? []) {
          for (const a of file.assertionResults ?? []) {
            console.log(`  ${a.status.toUpperCase().padEnd(7)} ${a.title}`);
            count(a.title, a.status);
            if (a.status === 'failed') {
              for (const m of a.failureMessages ?? [])
                console.log(
                  `          ${String(m).split('\n').slice(0, 3).join(' | ').slice(0, 600)}`,
                );
            }
          }
        }
      } else {
        count(`${suite.pkg} ${suite.args.join(' ')}`, 'no-report');
        console.log('  (no JSON report: the run did not get as far as the tests)');
        console.log(text.split(/\r?\n/).slice(-40).join('\n'));
      }
    }
  }
  console.log(`\n=== [${label}] TALLY over ${repeats} run(s)`);
  for (const [title, t] of tally) {
    const states = Object.entries(t)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    console.log(`TALLY [${label}] ${states} :: ${title}`);
  }
} catch (err) {
  console.log(`measure script error: ${err instanceof Error ? err.stack : String(err)}`);
}
process.exit(0);
