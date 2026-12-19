#!/usr/bin/env node
// permission-gate.mjs — the ONE list of the test files that set permissions
// for real, and the two commands that run and judge them (#1217).
//
// On Windows the permission reader and writer (packages/shared,
// private-folder.ts) run for real in these files: the opening of the Nodal
// folder, the secret writes (each gives its new file its own list), the
// folders of Nodal inside it. Two jobs of ci-windows.yml run exactly this
// list, each in a setting the full suite never meets: `constrained-language`
// (PowerShell's constrained language mode, set for the machine) and
// `standard-account` (an ordinary account, not the runner's elevated
// Administrator). Both read the list from here, so they cannot drift apart.
//
// What would make it incomplete: a test file that sets permissions for real
// and is not listed. The architecture scan of packages/shared
// (architecture.test.ts, "the permission gate") reads every test file of the
// repo for the calls that reach the writer, and fails on one that is neither
// listed here nor named in NOT_IN_THE_GATE with its reason. The scan reads
// text: a call reached through a helper of another name is not seen.
//
// Usage (from the checkout's root):
//   node scripts/permission-gate.mjs run <reports dir> [vitest arguments...]
//     runs vitest on each package's files, one JSON report per package, each
//     run through scripts/run-recording-exit.mjs, which writes how it ended
//     next to its report (`<package>.exit`); its own exit code says only
//     whether vitest could be started: the reports and the exits are the
//     verdict. A run started under another account gives no exit code
//     (Start-Process -Credential, measured on CI Windows, run 50441519109),
//     so the exit is read from the file wherever the gate runs. Before each
//     launch, what an earlier one left at those two paths is removed
//     (freshRunOutputs): a launcher cut while Node loads never touches its
//     file, and a vitest killed the same way never writes its report, so
//     either, left in place, would be read as this launch's;
//   node scripts/permission-gate.mjs check <reports dir>
//     judges each report with scripts/expect-tests-ran.mjs --exit-code-file:
//     red when a report is missing, when a named file passed no test, when a
//     test failed, or when the run did not exit 0 (an error raised outside
//     every test leaves a report where every case passed).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The test files that set permissions for real, by package. */
export const PERMISSION_GATE = [
  {
    dir: 'packages/shared',
    files: [
      'src/tests/nodal-instances.test.ts',
      'src/tests/state-files.test.ts',
      'src/tests/windows-powershell.test.ts',
      'src/tests/nodal-config-file.test.ts',
    ],
  },
  { dir: 'packages/secrets', files: ['src/tests/index.test.ts', 'src/tests/nodal-home.test.ts'] },
  { dir: 'packages/db', files: ['src/tests/master-key-guard.test.ts'] },
  {
    dir: 'apps/cli',
    files: [
      'src/tests/config.test.ts',
      'src/tests/nodal-home.test.ts',
      'src/tests/state-files-events.test.ts',
    ],
  },
];

/**
 * The proof with a second ordinary account: run by the `standard-account` job
 * only, which creates that account (scripts/run-tests-as-standard-account.ps1).
 * Its writer runs as the first account, its reader as the second.
 */
export const SECOND_ACCOUNT_GATE = {
  dir: 'packages/shared',
  writer: 'src/tests/second-account.test.ts',
  reader: 'src/tests/second-account-reader.test.ts',
};

/** Test files the scan finds that are not in the gate, each with why. */
export const NOT_IN_THE_GATE = {
  'apps/cli/src/tests/windows-powershell.test.ts':
    "reads the product's source for how it starts the system tools; runs none",
  'apps/web/src/lib/__tests__/cli-config-home.test.ts':
    'the permission reader is replaced by the test-kit fake (privateFolderAnswering)',
  'packages/shared/src/tests/architecture.test.ts': 'names the calls as text, in fixtures',
  'packages/shared/src/tests/private-folder-fake.test.ts':
    'calls the fake of the permission module (test-kit), never the real reader or writer',
  'packages/shared/src/tests/state-files-refusal-advice.test.ts':
    'the permission module is replaced by the test-kit fake (privateFolderAnswering)',
  'packages/shared/src/tests/shell-checklist.test.ts':
    'icacls command lines as data, classified, never run',
  'packages/shared/src/tests/shell-targets-decided-at-run-time.test.ts':
    'icacls command lines as data, classified, never run',
};

/** The report of a package, in `reports`. */
export function reportOf(reports, dir) {
  return join(reports, `${dir.replace(/[\\/]/g, '-')}.json`);
}

/** Where the run of a package writes how it ended, in `reports` (run-recording-exit.mjs). */
export function exitOf(reports, dir) {
  return join(reports, `${dir.replace(/[\\/]/g, '-')}.exit`);
}

/**
 * Remove what an earlier launch left at the two paths a launch for `dir`
 * writes: its report and the file run-recording-exit.mjs writes. A launcher
 * cut while Node loads, before its first line, never touches that file, and
 * no program can prevent it from inside: the caller makes sure the path holds
 * nothing from before. Same for the report. Throws, naming the path, when
 * what is there cannot be removed. Returns the two paths: a launch takes them
 * from here, so it cannot have them without their being cleared first.
 */
export function freshRunOutputs(reports, dir) {
  const paths = { report: reportOf(reports, dir), exit: exitOf(reports, dir) };
  for (const path of [paths.report, paths.exit]) {
    try {
      rmSync(path, { force: true });
    } catch (err) {
      throw new Error(
        `${path} is left from an earlier launch and cannot be removed: ${err.message}`,
      );
    }
    if (existsSync(path))
      throw new Error(`${path} is left from an earlier launch and is still there`);
  }
  return paths;
}

function vitestOf(dir) {
  const own = join(ROOT, dir, 'node_modules', 'vitest', 'vitest.mjs');
  return existsSync(own) ? own : join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
}

function run(reports, extra) {
  mkdirSync(reports, { recursive: true });
  let started = 0;
  for (const { dir, files } of PERMISSION_GATE) {
    console.log(`---- vitest in ${dir}`);
    let out;
    try {
      out = freshRunOutputs(reports, dir);
    } catch (err) {
      console.error(`vitest was not started in ${dir}: ${err.message}`);
      continue;
    }
    const r = spawnSync(
      process.execPath,
      [
        join(ROOT, 'scripts', 'run-recording-exit.mjs'),
        out.exit,
        process.execPath,
        vitestOf(dir),
        'run',
        ...files,
        ...extra,
        '--reporter=default',
        '--reporter=json',
        `--outputFile=${out.report}`,
        '--maxWorkers=2',
      ],
      { cwd: join(ROOT, dir), stdio: 'inherit', windowsHide: true },
    );
    if (r.error) console.error(`vitest could not be started in ${dir}: ${r.error.message}`);
    else started += 1;
    console.log(`---- vitest in ${dir} exited with ${r.status ?? r.signal}`);
  }
  return started === PERMISSION_GATE.length ? 0 : 1;
}

function check(reports) {
  let red = 0;
  for (const { dir, files } of PERMISSION_GATE) {
    const r = spawnSync(
      process.execPath,
      [
        join(ROOT, 'scripts', 'expect-tests-ran.mjs'),
        '--exit-code-file',
        exitOf(reports, dir),
        reportOf(reports, dir),
        ...files,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (r.status !== 0) {
      console.error(`${dir}: the check of its report failed (${r.status ?? r.signal})`);
      red = 1;
    }
  }
  return red;
}

function main() {
  const [command, reports, ...extra] = process.argv.slice(2);
  if ((command !== 'run' && command !== 'check') || !reports) {
    console.error(
      'usage: node scripts/permission-gate.mjs run|check <reports dir> [vitest arguments...]',
    );
    return 2;
  }
  return command === 'run' ? run(resolve(reports), extra) : check(resolve(reports));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
