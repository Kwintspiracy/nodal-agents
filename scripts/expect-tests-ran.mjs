#!/usr/bin/env node
// expect-tests-ran.mjs — refuses a vitest run in which a test file it names
// ran no test, or in which a test failed (#1217).
//
// A job that filters its tests by title (`-t`) is green when the filter keeps
// none: vitest reports every test skipped and exits 0 (measured on CI Windows,
// a filter that keeps no title, run 50427616584). A job whose whole point is
// to run some tests in a given setting would then be green without proof.
// This step reads vitest's JSON report and makes the job red when one of the
// files it names passed no test.
//
// It also makes it red when the report holds a failed test or a file that
// failed to load. A job that starts vitest under another account cannot read
// its exit code (Start-Process -Credential gives none, measured on CI Windows,
// run 50441519109): the report is then the only verdict, and a report is read
// whole or not at all.
//
// Usage: node scripts/expect-tests-ran.mjs <report.json> <test file>...

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The named files that passed no test in `report` (vitest's JSON reporter),
 * with what they did instead. A file is matched by the end of its path, so
 * the names can be written relative to the package that ran them.
 */
export function filesThatRanNothing(report, files) {
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  const norm = (p) => String(p).replace(/\\/g, '/');
  return files.flatMap((file) => {
    const want = norm(file).replace(/^\.\//, '');
    const found = results.filter((r) => norm(r.name).endsWith(`/${want}`) || norm(r.name) === want);
    if (found.length === 0) return [`${file}: not in the report`];
    const statuses = found.flatMap((r) => (r.assertionResults ?? []).map((a) => a.status));
    const passed = statuses.filter((s) => s === 'passed').length;
    if (passed > 0) return [];
    const counts = {};
    for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
    const said = Object.entries(counts)
      .map(([s, n]) => `${n} ${s}`)
      .join(', ');
    return [`${file}: no test passed (${said || 'no test'})`];
  });
}

/**
 * What failed in `report`: each failed test, and each file that failed
 * without a test to blame (it did not load). Empty when nothing did.
 */
export function whatFailed(report) {
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  return results.flatMap((r) => {
    const failed = (r.assertionResults ?? []).filter((a) => a.status === 'failed');
    if (failed.length > 0) return failed.map((a) => `${r.name}: ${a.fullName ?? a.title}`);
    return r.status === 'failed' ? [`${r.name}: ${r.message || 'the file failed'}`] : [];
  });
}

function main() {
  const [reportPath, ...files] = process.argv.slice(2);
  if (!reportPath || files.length === 0) {
    console.error('Usage: expect-tests-ran.mjs <report.json> <test file>...');
    process.exit(2);
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const failed = whatFailed(report);
  const missing = filesThatRanNothing(report, files);
  if (failed.length > 0) {
    console.error(`${failed.length} failed in the report:`);
    for (const f of failed) console.error(`  ${f}`);
  }
  if (missing.length > 0) {
    console.error('These test files ran no test, so the job proves nothing for them:');
    for (const m of missing) console.error(`  ${m}`);
  }
  if (failed.length > 0 || missing.length > 0) process.exit(1);
  console.log(
    `Every named test file passed at least one test, and none failed (${files.length} files).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
