#!/usr/bin/env node
// gate-summary.mjs — THROWAWAY (measure/1217-gate, never merged). The last
// step of each measuring job: prints what really happened, and exits 0 whatever
// it finds.
//   - each step's outcome, as GitHub recorded it (passed in --outcome);
//   - each vitest JSON report: its own verdict, then per test file its state
//     and counts, each failed test (×, with the first line of its failure),
//     and each skipped, pending or todo test (↓);
//   - each run report of NODAL_VITEST_REPORT_DIR (the Windows shards): its end
//     reason, unhandled errors, unfinished files, and every file not passed;
//   - from each log: the lines vitest prints per file and in its tally, every
//     × and ↓, and the MEASURE lines.
//
// Usage: node scripts/measure/gate-summary.mjs [--outcome name=value]...
//   [--vitest-json file|dir]... [--run-reports dir]... [--log file]...

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const opts = { outcome: [], 'vitest-json': [], 'run-reports': [], log: [] };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const key = (argv[i] ?? '').replace(/^--/, '');
  if (!(key in opts) || argv[i + 1] === undefined) {
    console.log(`SUMMARY: argument not understood: ${argv[i]}`);
    continue;
  }
  opts[key].push(argv[i + 1]);
}

function jsonFiles(path) {
  if (!existsSync(path)) return { missing: true, files: [] };
  if (statSync(path).isDirectory()) {
    return {
      missing: false,
      files: readdirSync(path)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => join(path, f)),
    };
  }
  return { missing: false, files: [path] };
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch (err) {
    console.log(`  could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

const firstLine = (s) =>
  String(s ?? '')
    .split(/\r?\n/)
    .find((l) => l.trim() !== '') ?? '';

console.log('==================== MEASURE #1217 SUMMARY ====================');
console.log('---- step outcomes');
for (const o of opts.outcome) console.log(`  ${o}`);

for (const path of opts['vitest-json']) {
  const { missing, files } = jsonFiles(path);
  console.log(`---- vitest JSON: ${path}${missing ? ' (MISSING)' : ''}`);
  if (!missing && files.length === 0) console.log('  no JSON report in it');
  for (const file of files) {
    const r = readJson(file);
    if (r === null) continue;
    console.log(
      `  ${file}: success=${r.success} total=${r.numTotalTests} passed=${r.numPassedTests} ` +
        `failed=${r.numFailedTests} pending=${r.numPendingTests} todo=${r.numTodoTests} ` +
        `failedSuites=${r.numFailedTestSuites}`,
    );
    for (const t of r.testResults ?? []) {
      const by = {};
      for (const a of t.assertionResults ?? []) by[a.status] = (by[a.status] ?? 0) + 1;
      const counts = Object.entries(by)
        .map(([k, v]) => `${v} ${k}`)
        .join(', ');
      console.log(`    ${t.name}: ${t.status}; Tests ${counts || 'none'}`);
      if (t.message) console.log(`      file message: ${firstLine(t.message)}`);
      for (const a of t.assertionResults ?? []) {
        if (a.status === 'failed') {
          console.log(`      × ${a.fullName ?? a.title}: ${firstLine(a.failureMessages?.[0])}`);
        } else if (a.status !== 'passed') {
          console.log(`      ↓ [${a.status}] ${a.fullName ?? a.title}`);
        }
      }
    }
  }
}

for (const path of opts['run-reports']) {
  const { missing, files } = jsonFiles(path);
  console.log(`---- run reports: ${path}${missing ? ' (MISSING)' : ''}`);
  for (const file of files) {
    const r = readJson(file);
    if (r === null || !Array.isArray(r.files)) continue;
    const notPassed = r.files.filter((f) => f.state !== 'passed');
    console.log(
      `  ${r.package}: reason=${r.reason} files=${r.files.length} not passed=${notPassed.length} ` +
        `unhandled=${r.unhandledErrors.length} unfinished=${r.unfinished.length}`,
    );
    for (const e of r.unhandledErrors) console.log(`    unhandled: ${firstLine(e)}`);
    for (const f of r.unfinished) console.log(`    unfinished: ${f}`);
    for (const f of notPassed) console.log(`    ${f.state}: ${f.file} ${JSON.stringify(f.tests)}`);
  }
}

// The vitest and gate lines, then (Linux measure) what the other checks print
// when they find something: tsc, eslint, prettier, turbo's tally, Playwright's
// tally and its failed journeys.
const KEEP =
  /MEASURE #1217|while the config was written|Test Files|Tests\s+\d|\(\d+ tests?[ |)]|×|↓|FAIL|Verdicts|ERROR|exited with|TEE-RUN|Every named test file|no test|skipped|premise|error TS\d+|✖ \d+ problem|\d+:\d+\s+error\s|\[warn\]|Code style issues|Tasks:\s+\d|Cached:\s+\d|Failed:\s|ERR_PNPM|\b\d+ (passed|failed|flaky|did not run)\b|✘/;
for (const file of opts.log) {
  console.log(`---- log: ${file}${existsSync(file) ? '' : ' (MISSING)'}`);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
    if (KEEP.test(line)) console.log(`  ${line.replace(/\x1b\[[0-9;]*m/g, '')}`);
  }
}
console.log('==================== END OF SUMMARY ====================');
process.exit(0);
