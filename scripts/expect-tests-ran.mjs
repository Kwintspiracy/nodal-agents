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
// failed to load, and when the report does not say `success: true`. A report
// is read whole or not at all.
//
// With `--exit-code-file`, the report is not the verdict alone; without it,
// it is, for this script. What vitest 4.1.6 writes there
// (JsonReporter.onTestRunEnd, read in vitest/dist/chunks/index.*.js): the
// counts of suites and tests by state, each file with its cases, and
// `success`, which is `(files.length > 0 || passWithNoTests) &&
// numFailedTestSuites === 0 && numFailedTests === 0`. What it does not: an
// error raised outside every test, such as a rejection nobody catches. vitest
// then exits 1 with a report where every case passed and `success` is true
// (measured with vitest 4.1.6), which this script alone cannot see. So the
// run's exit code has to be part of the verdict: either the job lets the step
// that runs vitest fail on it (the script is then called after a green run
// only), or, when the job cannot read it (a run started
// under another account: Start-Process -Credential gives none, measured on CI
// Windows, run 50441519109), the run goes through `run-recording-exit.mjs`,
// which writes it into a file, and `--exit-code-file <file>` makes this step
// red unless that file says 0. The file holds one of four states (see
// run-recording-exit.mjs): `started` (written before the command starts, so a
// launch cut after the launcher wrote it never leaves an earlier `0` in place;
// a launcher that ends before it opened the file for writing leaves an
// earlier file as it was, and what the caller does about it is in
// run-recording-exit.mjs), `<code>`,
// `signal <NAME>` or `error <message>`. Only `0` is green; a missing or empty
// file is red too.
//
// With `--no-skip`, it also makes the job red when a case of a named file
// did not run (skipped, pending, todo: any status other than passed or
// failed), naming each one. A job that exists to run some cases in a given
// setting proves nothing for a case that skipped there, and a file where one
// case passed still hides the others.
//
// Limits, known and not handled here:
//   - a named file is recognised by the end of its path, so two packages in
//     one report with the same relative path can be taken for each other;
//   - that end is compared as written, slashes aside: a name written with
//     another case than the report's (`SRC/Tests/a.test.ts` on Windows) or
//     with `..` matches nothing. Never green by mistake: such a file is
//     "not in the report", red every time;
//   - `--no-skip` sees a case that was REGISTERED and then skipped, not a
//     case the file never registers (`if (...) it(...)`).
//
// Usage: node scripts/expect-tests-ran.mjs [--no-skip] [--exit-code-file <file>] <report.json> <test file>...
// The options come before the report, in any order; an unknown or repeated
// one is a usage error (exit 2): a second `--exit-code-file` would otherwise
// silently replace the first.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The named files that passed no test in `report` (vitest's JSON reporter),
 * with what they did instead. A file is matched by the end of its path, so
 * the names can be written relative to the package that ran them.
 */
export function filesThatRanNothing(report, files) {
  return files.flatMap((file) => {
    const found = resultsFor(report, file);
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

/** How a case is named in what this script says: never `undefined`. */
function caseName(a) {
  return a?.fullName ?? a?.title ?? 'a case the report gives no name';
}

/** The results of `report` for the named `file`, matched by the end of its path. */
function resultsFor(report, file) {
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  const norm = (p) => String(p).replace(/\\/g, '/');
  const want = norm(file).replace(/^\.\//, '');
  return results.filter((r) => norm(r.name).endsWith(`/${want}`) || norm(r.name) === want);
}

/**
 * Every case of the named files that did not run: any status other than
 * passed or failed (skipped, pending, todo), with its file and its name. A
 * file the report does not hold is left to `filesThatRanNothing`.
 */
export function casesThatDidNotRun(report, files) {
  return files.flatMap((file) =>
    resultsFor(report, file).flatMap((r) =>
      (r.assertionResults ?? [])
        .filter((a) => a.status !== 'passed' && a.status !== 'failed')
        .map((a) => `${file}: ${a.status} "${caseName(a)}"`),
    ),
  );
}

/**
 * What failed in `report`: each failed test, and each file that failed
 * without a test to blame (it did not load). Empty when nothing did.
 */
export function whatFailed(report) {
  const results = Array.isArray(report?.testResults) ? report.testResults : [];
  return results.flatMap((r) => {
    const failed = (r.assertionResults ?? []).filter((a) => a.status === 'failed');
    if (failed.length > 0) return failed.map((a) => `${r.name}: ${caseName(a)}`);
    return r.status === 'failed' ? [`${r.name}: ${r.message || 'the file failed'}`] : [];
  });
}

/**
 * What the report's own verdict says against it: `success` anything but true,
 * with the counts it gives, those it holds only. A report without the field
 * is not one vitest wrote whole, and is red.
 */
export function reportVerdict(report) {
  if (report?.success === true) return [];
  const isObject = report !== null && typeof report === 'object' && !Array.isArray(report);
  const counts = isObject
    ? ['numFailedTestSuites', 'numFailedTests', 'numTotalTests']
        .filter((k) => typeof report[k] === 'number')
        .map((k) => `${k} ${report[k]}`)
    : [];
  const said = counts.length > 0 ? ` (${counts.join(', ')})` : '';
  return isObject && 'success' in report
    ? [`the report says success: ${JSON.stringify(report.success)}${said}`]
    : [
        `the report has no success field: it is not a vitest JSON report, or it was cut short${said}`,
      ];
}

/**
 * What the file written by run-recording-exit.mjs says against the run: null
 * when it says 0, otherwise what it holds, or why it could not be read.
 */
export function recordedExitProblem(path) {
  let said;
  try {
    said = readFileSync(path, 'utf8').trim();
  } catch (err) {
    return `the exit code file ${path} could not be read: ${err.code ?? err.message}`;
  }
  if (said === '0') return null;
  if (said === '') return `the exit code file ${path} is empty`;
  return /^\d+$/.test(said)
    ? `the run exited ${said} (${path})`
    : `the run did not exit with a code: ${said} (${path})`;
}

const USAGE =
  'Usage: expect-tests-ran.mjs [--no-skip] [--exit-code-file <file>] <report.json> <test file>...';

/** The command line: options before the report, in any order. Throws USAGE otherwise. */
export function parseArgs(args) {
  const out = { noSkip: false, exitCodeFile: null, reportPath: null, files: [] };
  let i = 0;
  const seen = new Set();
  for (; i < args.length && args[i].startsWith('--'); i += 1) {
    // A repeated option is refused: a second `--exit-code-file` would replace
    // the first in silence, and the first could be the one that says red.
    if (seen.has(args[i])) throw new Error(USAGE);
    seen.add(args[i]);
    if (args[i] === '--no-skip') out.noSkip = true;
    else if (
      args[i] === '--exit-code-file' &&
      args[i + 1] !== undefined &&
      !args[i + 1].startsWith('--')
    )
      out.exitCodeFile = args[++i];
    else throw new Error(USAGE);
  }
  [out.reportPath, ...out.files] = args.slice(i);
  // After the report every argument is a file: one that reads as an option is
  // an option misplaced, refused rather than looked for as a file.
  if (out.files.some((f) => f.startsWith('--'))) throw new Error(USAGE);
  if (!out.reportPath || out.files.length === 0) throw new Error(USAGE);
  return out;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const { noSkip, exitCodeFile, reportPath, files } = opts;
  // Said before the report is read: a report that cannot be read must not hide it.
  const exitProblem = exitCodeFile === null ? null : recordedExitProblem(exitCodeFile);
  if (exitProblem !== null) console.error(exitProblem);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const verdict = reportVerdict(report);
  const failed = whatFailed(report);
  const missing = filesThatRanNothing(report, files);
  const notRun = noSkip ? casesThatDidNotRun(report, files) : [];
  for (const v of verdict) console.error(v);
  if (failed.length > 0) {
    console.error(`${failed.length} failed in the report:`);
    for (const f of failed) console.error(`  ${f}`);
  }
  if (missing.length > 0) {
    console.error('These test files ran no test, so the job proves nothing for them:');
    for (const m of missing) console.error(`  ${m}`);
  }
  if (notRun.length > 0) {
    console.error('These cases did not run, so the job proves nothing for them:');
    for (const c of notRun) console.error(`  ${c}`);
  }
  if (
    exitProblem !== null ||
    verdict.length > 0 ||
    failed.length > 0 ||
    missing.length > 0 ||
    notRun.length > 0
  ) {
    process.exit(1);
  }
  const ran = noSkip
    ? `Every case of the named test files ran, and none failed (${files.length} files).`
    : `Every named test file passed at least one test, and none failed (${files.length} files).`;
  console.log(exitCodeFile === null ? ran : `${ran} The run exited 0.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
