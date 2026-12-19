#!/usr/bin/env node
// leg-verdict.mjs — THROWAWAY (measure/1217-gate, never merged). The
// inverted step of a mutation leg: the mutation in scripts/measure/mutations
// was put in place, the job's own steps ran on it, and this step says whether
// they went red FOR THE EXPECTED REASON. It prints every line it relies on
// and exits 0 only when each expectation of the leg is found. The step that
// runs it carries `continue-on-error`: the job stays green whatever it finds,
// and the summary prints its outcome.
//
// Usage: node scripts/measure/leg-verdict.mjs <leg> <outcome of the judged step>
//   [--log name=file]...
// The leg `measure` (no mutation) expects the judged step green and no failed
// case at all: the same script judges the measure and its five legs.

import { existsSync, readFileSync } from 'node:fs';

const [leg, outcome, ...rest] = process.argv.slice(2);
const logs = {};
for (let i = 0; i < rest.length; i += 2) {
  const [name, file] = String(rest[i + 1] ?? '').split('=');
  if (rest[i] !== '--log' || !name || !file) {
    console.log(`LEG: argument not understood: ${rest[i]} ${rest[i + 1] ?? ''}`);
    process.exit(2);
  }
  logs[name] = existsSync(file) ? readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*m/g, '') : null;
}

// The prefix turbo puts before each line of a package's task
// (`@nodal-agents/shared:test: `, measure 5's `test` shards) is taken out,
// so a `×` or `FAIL` it carries is still first on its line.
const lines = (name) =>
  (logs[name] ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^(@[\w-]+\/)?[\w.-]+:(test|typecheck|build):\s?/, ''));
// A failed case, as vitest's default reporter prints it: `×` FIRST on the
// line, before the case, or `FAIL` first, before the file and the case in the
// failure summary. Anywhere else on a line it is not one: run 50487362529
// took "✓ 12 relecteurs × 50 constats", a case that passed, for a failure.
// In std.log (the standard-account legs) only the `FAIL` lines count: the
// script prints what the accounts wrote through Get-Content and Write-Host
// of Windows PowerShell 5.1, which decode vitest's UTF-8 signs wrongly (`✓`
// reads `�o"` there), so a `×` is never recognised in that log. That is
// enough: vitest writes a `FAIL` line for each failed case.
const failedCase = (l) => /^\s*(×|FAIL)\s/.test(l);
const failed = (name) => lines(name).filter(failedCase);
const holding = (name, text) => lines(name).filter((l) => l.includes(text));
// A mutation that does not compile proves nothing about what it changes: run
// 50487362529's red-first leg went red on a quote that ended the string early
// (`Transform failed`, `PARSE_ERROR`), never in constrained language mode.
// A missing log proves nothing either: never "none".
const compiled = (name) => {
  if (logs[name] === null) return [];
  const broken = lines(name).filter((l) => /Transform failed|PARSE_ERROR/.test(l));
  return broken.length === 0 ? ['none'] : broken;
};

/** Each expectation: what it says, and the lines that prove it (none = not found). */
function expectations() {
  switch (leg) {
    case 'measure':
      return [
        ['the judged step is green', outcome === 'success' ? [`outcome=${outcome}`] : []],
        ...Object.keys(logs).map((n) => [
          `no failed case in ${n}`,
          logs[n] !== null && failed(n).length === 0 ? ['none'] : failed(n),
          true,
        ]),
      ];
    case 'red-first':
      return [
        ['the judged step is red', outcome === 'failure' ? [`outcome=${outcome}`] : []],
        ['the mutation compiled', compiled('run'), true],
        ['a case of the gate failed', failed('run')],
        [
          'for the reason: the constrained language mode refused the method call',
          lines('run').filter((l) => /Cannot invoke method|core types/.test(l)),
        ],
      ];
    case 'outside-test':
      return [
        ['the judged step is red', outcome === 'failure' ? [`outcome=${outcome}`] : []],
        ['the mutation compiled', compiled('run'), true],
        [
          'the error raised outside every test is in the run',
          holding('run', 'left behind by the measure'),
        ],
        ['the check read the recorded exit 1', holding('check', 'the run exited 1')],
        [
          'no case failed: the report alone would have been green',
          logs.run !== null &&
          logs.check !== null &&
          failed('run').length === 0 &&
          holding('check', 'failed in the report').length === 0
            ? ['none']
            : [...failed('run'), ...holding('check', 'failed in the report')],
          true,
        ],
      ];
    case 'read-as-change':
      return [
        ['the judged step is red', outcome === 'failure' ? [`outcome=${outcome}`] : []],
        ['the mutation compiled', compiled('run'), true],
        [
          'the case of a read entry set on the Nodal folder failed',
          failed('run').filter((l) => l.includes('lets Users READ')),
        ],
      ];
    case 'new-not-protected':
    case 'existing-not-relisted':
      return [
        ['the judged step is red', outcome === 'failure' ? [`outcome=${outcome}`] : []],
        ['the mutation compiled', compiled('std'), true],
        [
          'the writer of the two-account proof failed',
          failed('std').filter((l) => l.includes('a read entry set on the folder')),
        ],
      ];
    case 'reset-first':
      return [
        ['the judged step is red', outcome === 'failure' ? [`outcome=${outcome}`] : []],
        ['the mutation compiled', compiled('std'), true],
        [
          "the reader's call-by-call case failed",
          failed('std').filter((l) => l.includes('repaired call by call')),
        ],
        [
          'for the reason: the second account read the key during the repair',
          holding('std', 'the key, before the repair and after each of its calls').filter((l) =>
            l.includes('read CUT-KEY'),
          ),
        ],
      ];
    default:
      console.log(`LEG: unknown leg ${leg}`);
      process.exit(2);
  }
}

let ok = true;
console.log(`---- LEG ${leg}`);
// The two-account proof's reader, everything it wrote, as the script printed it
// (between its two markers), colours taken out: what it failed on is read
// there, not in the job's colour.
if (logs.std) {
  const all = lines('std');
  const from = all.findIndex((l) => l.includes('---- second-account-reader, what it wrote'));
  const to = all.findIndex(
    (l, i) => i > from && /^---- second-account-reader (ended|did not)/.test(l),
  );
  console.log(
    `---- the second account's reader, in full (${from < 0 ? 'NOT FOUND' : 'from its marker'})`,
  );
  if (from >= 0) for (const l of all.slice(from, to < 0 ? undefined : to + 1)) console.log(l);
}
for (const [name, file] of Object.entries(logs)) {
  if (file === null) console.log(`LEG ${leg}: log ${name} is MISSING`);
}
for (const [what, proof, negative] of expectations()) {
  // A negative expectation (nothing failed) is met when its proof is `none`.
  const met = negative ? proof.length === 1 && proof[0] === 'none' : proof.length > 0;
  if (!met) ok = false;
  console.log(`LEG ${leg}: ${met ? 'FOUND' : 'NOT FOUND'}: ${what}`);
  for (const l of proof.slice(0, 8)) console.log(`    ${l.trim().slice(0, 300)}`);
}
console.log(`LEG ${leg}: ${ok ? 'as expected' : 'NOT as expected'}`);
process.exit(ok ? 0 : 1);
