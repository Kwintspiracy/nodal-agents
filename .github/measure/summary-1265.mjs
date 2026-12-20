// summary-1265.mjs <dir> <run...> : per run of the measure, what vitest's JSON
// report says: the counts, then every failed or skipped case by name, and every
// file that failed outside a case. Prints and exits 0 (green by construction).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...runs] = process.argv.slice(2);
for (const run of runs) {
  const file = join(dir, `run-${run}.json`);
  if (!existsSync(file)) {
    console.log(`MEASURE run ${run}: NO REPORT (${file})`);
    continue;
  }
  const r = JSON.parse(readFileSync(file, 'utf-8'));
  console.log(
    `MEASURE run ${run}: suites ${r.numTotalTestSuites} | tests ${r.numTotalTests}, passed ${r.numPassedTests}, failed ${r.numFailedTests}, skipped ${r.numPendingTests + (r.numTodoTests ?? 0)}`,
  );
  for (const f of r.testResults) {
    const name = f.name.replace(/\\/g, '/').replace(/^.*?\/(packages|apps)\//, '$1/');
    if (f.status === 'failed' && f.assertionResults.every((a) => a.status !== 'failed')) {
      console.log(`  FILE FAILED ${name}: ${String(f.message).split('\n')[0].slice(0, 300)}`);
    }
    for (const a of f.assertionResults) {
      if (a.status === 'passed') continue;
      const why =
        a.status === 'failed'
          ? `: ${String(a.failureMessages?.[0] ?? '')
              .split('\n')[0]
              .slice(0, 300)}`
          : '';
      console.log(`  ${a.status.toUpperCase()} ${name} > ${a.fullName}${why}`);
    }
  }
}
