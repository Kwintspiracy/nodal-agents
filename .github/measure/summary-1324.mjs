// summary-1324.mjs (measure branch only): for one probe file, prints vitest's
// own "Test Files" / "Tests" lines from its log, every case with its state
// from the JSON report, then runs `expect-tests-ran --no-skip` on that report
// and prints its exit code. Always exits 0: the verdict is read, not enforced.
//
// node summary-1324.mjs <label> <vitest log> <vitest json> <test file>
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const [label, log, json, file] = process.argv.slice(2);
const say = (line) => console.log(`MEASURE ${label} ${line}`);

if (existsSync(log)) {
  const plain = readFileSync(log, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
  for (const line of plain.split(/\r?\n/)) {
    if (/^\s*(Test Files|Tests)\s/.test(line)) say(line.trim());
  }
} else {
  say(`no vitest log at ${log}`);
}

if (existsSync(json)) {
  const report = JSON.parse(readFileSync(json, 'utf8'));
  for (const result of report.testResults ?? []) {
    for (const a of result.assertionResults ?? []) {
      say(`case ${a.status}: ${a.fullName}`);
      // A failed witness case: what each name left, as the test words it.
      const lines = (a.failureMessages ?? [])
        .join('\n')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split(/\r?\n/)
        .filter((l) => /witness (present|absent)/.test(l));
      for (const l of [...new Set(lines)].slice(0, 12)) say(`    ${l.trim()}`);
    }
  }
  say(`success=${String(report.success)}`);
} else {
  say(`no vitest report at ${json}`);
}

const ran = spawnSync(process.execPath, ['scripts/expect-tests-ran.mjs', '--no-skip', json, file], {
  encoding: 'utf8',
});
for (const line of `${ran.stdout}${ran.stderr}`.split(/\r?\n/)) if (line !== '') say(`  ${line}`);
say(`expect-tests-ran --no-skip exit=${String(ran.status)}`);
process.exit(0);
