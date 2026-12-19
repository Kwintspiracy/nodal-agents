#!/usr/bin/env node
// mutation-caught.mjs — ONLY on a mutation/… or measure/… branch, never merged.
// Reads vitest's JSON report and prints every failed test and the counts.
//   --expect-red <title part>...  exit 0 when every named test failed (the
//                                 mutation is caught), 1 otherwise.
//   --print                       a measure: print, exit 0.
import { readFileSync } from 'node:fs';

const [report, mode, ...titles] = process.argv.slice(2);
const json = JSON.parse(readFileSync(report, 'utf8'));
const all = (json.testResults ?? []).flatMap((r) => r.assertionResults ?? []);
const count = (s) => all.filter((a) => a.status === s).length;
const failed = all.filter((a) => a.status === 'failed');
console.log(
  `passed ${count('passed')}, failed ${count('failed')}, skipped ${count('skipped') + count('pending')}`,
);
for (const a of failed) {
  console.log(`  RED  ${a.title}`);
  for (const m of a.failureMessages ?? [])
    console.log(`       ${String(m).split('\n')[0].slice(0, 400)}`);
}
if (mode === '--print') process.exit(0);
if (mode !== '--expect-red' || titles.length === 0) {
  console.error('Usage: mutation-caught.mjs <report> --print | --expect-red <title part>...');
  process.exit(2);
}
const missed = titles.filter(
  (t) => !failed.some((a) => a.title.includes(t) || (a.fullName ?? '').includes(t)),
);
if (missed.length > 0) {
  console.error('NOT CAUGHT: these tests did not fail:');
  for (const t of missed) console.error(`  ${t}`);
  process.exit(1);
}
console.log(`CAUGHT: the ${titles.length} expected tests failed.`);
