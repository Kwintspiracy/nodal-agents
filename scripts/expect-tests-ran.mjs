#!/usr/bin/env node
// expect-tests-ran.mjs — refuses a vitest run in which a test file it names
// ran no test (#1217).
//
// A job that filters its tests by title (`-t`) is green when the filter keeps
// none: vitest reports every test skipped and exits 0 (measured on CI Windows,
// a filter that keeps no title, run 50427616584). A job whose whole point is
// to run some tests in a given setting would then be green without proof.
// This step reads vitest's JSON report and makes the job red when one of the
// files it names passed no test.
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

function main() {
  const [reportPath, ...files] = process.argv.slice(2);
  if (!reportPath || files.length === 0) {
    console.error('Usage: expect-tests-ran.mjs <report.json> <test file>...');
    process.exit(2);
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const missing = filesThatRanNothing(report, files);
  if (missing.length > 0) {
    console.error('These test files ran no test, so the job proves nothing for them:');
    for (const m of missing) console.error(`  ${m}`);
    process.exit(1);
  }
  console.log(`Every named test file passed at least one test (${files.length} files).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
