// expect-tests-ran.test.mjs — the step that makes a filtered job red when a
// named test file ran no test.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  casesThatDidNotRun,
  filesThatRanNothing,
  parseArgs,
  recordedExitProblem,
  reportVerdict,
  whatFailed,
} from '../expect-tests-ran.mjs';
import { watchRegistry } from '../../packages/test-kit/src/process-watch.ts';

/**
 * A pid written by a command, or null while there is none: a strictly
 * positive integer, written whole. Anything else (an empty file caught between
 * its creation and its write, 0, a negative or a text) is "not written yet",
 * never a pid: `process.kill(0)` would reach this very process group.
 */
function pidIn(text) {
  return typeof text === 'string' && /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
}

describe('pidIn: what the launcher cases take as a pid', () => {
  it('a strictly positive integer is a pid; empty, 0, negative, text, a fraction or nothing is not yet one', () => {
    expect(['4141', '', '0', '-3', '12x', 'abc', '1.5', ' 42', null].map(pidIn)).toEqual([
      4141,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

const file = (name, ...statuses) => ({
  name: `D:\\a\\repo\\packages\\shared\\${name.replace(/\//g, '\\')}`,
  assertionResults: statuses.map((status) => ({ status })),
});

describe('expect-tests-ran: a filtered job is red when a named file ran no test', () => {
  it('every named file passed at least one test: nothing to say', () => {
    const report = {
      testResults: [
        file('src/tests/a.test.ts', 'passed', 'skipped'),
        file('src/tests/b.test.ts', 'passed'),
      ],
    };
    expect(filesThatRanNothing(report, ['src/tests/a.test.ts', 'src/tests/b.test.ts'])).toEqual([]);
  });

  it('a filter that keeps no test: every file named, with what it did instead', () => {
    const report = {
      testResults: [
        file('src/tests/a.test.ts', 'skipped', 'skipped'),
        file('src/tests/b.test.ts', 'passed'),
      ],
    };
    expect(filesThatRanNothing(report, ['src/tests/a.test.ts', 'src/tests/b.test.ts'])).toEqual([
      'src/tests/a.test.ts: no test passed (2 skipped)',
    ]);
  });

  it('a file the run did not load at all is named, never taken as fine', () => {
    const report = { testResults: [file('src/tests/a.test.ts', 'passed')] };
    expect(filesThatRanNothing(report, ['src/tests/a.test.ts', 'src/tests/c.test.ts'])).toEqual([
      'src/tests/c.test.ts: not in the report',
    ]);
  });

  it('a report with no results: every file named', () => {
    expect(filesThatRanNothing({}, ['src/tests/a.test.ts'])).toEqual([
      'src/tests/a.test.ts: not in the report',
    ]);
  });

  it('a name written with another case or with ".." matches nothing: "not in the report", red, never green by mistake', () => {
    const report = { testResults: [file('src/tests/a.test.ts', 'passed')] };
    expect(
      filesThatRanNothing(report, ['SRC/Tests/a.test.ts', 'src/other/../tests/a.test.ts']),
    ).toEqual([
      'SRC/Tests/a.test.ts: not in the report',
      'src/other/../tests/a.test.ts: not in the report',
    ]);
  });

  it('only failed tests: no test passed, said with the count', () => {
    const report = { testResults: [file('src/tests/a.test.ts', 'failed')] };
    expect(filesThatRanNothing(report, ['src/tests/a.test.ts'])).toEqual([
      'src/tests/a.test.ts: no test passed (1 failed)',
    ]);
  });
});

describe('expect-tests-ran: what failed in the report', () => {
  it('a report where everything passed or was skipped: nothing failed', () => {
    const report = { testResults: [file('src/tests/a.test.ts', 'passed', 'skipped', 'pending')] };
    expect(whatFailed(report)).toEqual([]);
  });

  it('each failed test is named, with its file', () => {
    const report = {
      testResults: [
        {
          ...file('src/tests/a.test.ts', 'passed'),
          assertionResults: [
            { status: 'passed', fullName: 'one' },
            { status: 'failed', fullName: 'the folder is made private' },
          ],
        },
        file('src/tests/b.test.ts', 'passed'),
      ],
    };
    expect(whatFailed(report)).toEqual([
      'D:\\a\\repo\\packages\\shared\\src\\tests\\a.test.ts: the folder is made private',
    ]);
  });

  it('a file that failed to load, with no test to blame: named with its message', () => {
    const report = {
      testResults: [
        {
          name: 'C:/r/src/tests/c.test.ts',
          status: 'failed',
          message: 'Cannot find module',
          assertionResults: [],
        },
      ],
    };
    expect(whatFailed(report)).toEqual(['C:/r/src/tests/c.test.ts: Cannot find module']);
  });

  it('a case the report gives no name: said so, never "undefined"', () => {
    const report = {
      testResults: [
        {
          name: 'C:/r/src/tests/a.test.ts',
          assertionResults: [{ status: 'failed' }, { status: 'skipped' }],
        },
      ],
    };
    expect({
      failed: whatFailed(report),
      notRun: casesThatDidNotRun(report, ['src/tests/a.test.ts']),
    }).toEqual({
      failed: ['C:/r/src/tests/a.test.ts: a case the report gives no name'],
      notRun: ['src/tests/a.test.ts: skipped "a case the report gives no name"'],
    });
  });
});

const named = (name, ...cases) => ({
  name: `D:\\a\\repo\\apps\\cli\\${name.replace(/\//g, '\\')}`,
  assertionResults: cases.map(([status, fullName]) => ({ status, fullName })),
});

describe('expect-tests-ran --no-skip: a case of a named file that did not run is named', () => {
  it('skipped, pending and todo cases of the named files, each with its file and name', () => {
    const report = {
      testResults: [
        named(
          'src/tests/a.test.ts',
          ['passed', 'one'],
          ['skipped', 'guard declared off Windows'],
          ['pending', 'later'],
          ['todo', 'to write'],
          ['failed', 'red'],
        ),
        named('src/tests/other.test.ts', ['skipped', 'not named, not judged']),
      ],
    };
    expect(casesThatDidNotRun(report, ['src/tests/a.test.ts'])).toEqual([
      'src/tests/a.test.ts: skipped "guard declared off Windows"',
      'src/tests/a.test.ts: pending "later"',
      'src/tests/a.test.ts: todo "to write"',
    ]);
  });

  it('every case ran (passed or failed): nothing to say', () => {
    const report = {
      testResults: [named('src/tests/a.test.ts', ['passed', 'x'], ['failed', 'y'])],
    };
    expect(casesThatDidNotRun(report, ['src/tests/a.test.ts'])).toEqual([]);
  });
});

describe('expect-tests-ran, the command: its exit and what it says', () => {
  const script = fileURLToPath(new URL('../expect-tests-ran.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'expect-tests-ran-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const report = join(dir, 'report.json');
  writeFileSync(
    report,
    JSON.stringify({
      success: true,
      numFailedTestSuites: 0,
      numFailedTests: 0,
      numTotalTests: 2,
      testResults: [named('src/tests/a.test.ts', ['passed', 'one'], ['skipped', 'the guard'])],
    }),
  );

  it('one case passed, one skipped: green without --no-skip', () => {
    const r = run(report, 'src/tests/a.test.ts');
    expect({ status: r.status, stdout: r.stdout.trim() }).toEqual({
      status: 0,
      stdout: 'Every named test file passed at least one test, and none failed (1 files).',
    });
  });

  it('the same report with --no-skip: red, the case named', () => {
    const r = run('--no-skip', report, 'src/tests/a.test.ts');
    expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({
      status: 1,
      stderr:
        'These cases did not run, so the job proves nothing for them:\n' +
        '  src/tests/a.test.ts: skipped "the guard"',
    });
  });

  it('a report that is not there: exit 1, the path in what it says', () => {
    const missing = join(dir, 'no-report.json');
    const r = run('--no-skip', missing, 'src/tests/a.test.ts');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('ENOENT');
    expect(r.stderr).toContain(missing);
  });

  it('a report that is not JSON: exit 1, said as a parse error', () => {
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ "testResults": [');
    const r = run(broken, 'src/tests/a.test.ts');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SyntaxError');
  });

  const USAGE =
    'Usage: expect-tests-ran.mjs [--no-skip] [--exit-code-file <file>] <report.json> <test file>...';

  it('no file named: usage, exit 2', () => {
    const r = run('--no-skip', report);
    expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({ status: 2, stderr: USAGE });
  });

  it('an option after the report, or unknown: usage, exit 2, never looked for as a file', () => {
    for (const args of [
      [report, '--no-skip', 'src/tests/a.test.ts'],
      ['--skip-nothing', report, 'src/tests/a.test.ts'],
    ]) {
      const r = run(...args);
      expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({ status: 2, stderr: USAGE });
    }
  });

  const exitFile = (name, text) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };

  it('--exit-code-file saying 0, in either order with --no-skip: the run is green only on it', () => {
    const zero = exitFile('zero.txt', '0\n');
    const clean = join(dir, 'clean.json');
    writeFileSync(
      clean,
      JSON.stringify({
        success: true,
        testResults: [named('src/tests/a.test.ts', ['passed', 'one'])],
      }),
    );
    for (const args of [
      ['--no-skip', '--exit-code-file', zero],
      ['--exit-code-file', zero, '--no-skip'],
    ]) {
      const r = run(...args, clean, 'src/tests/a.test.ts');
      expect({ status: r.status, stdout: r.stdout.trim() }).toEqual({
        status: 0,
        stdout:
          'Every case of the named test files ran, and none failed (1 files). The run exited 0.',
      });
    }
  });

  it('--exit-code-file saying anything but 0, or absent: red, said, whatever the report says', () => {
    const cases = [
      [exitFile('one.txt', '1\n'), `the run exited 1 (${join(dir, 'one.txt')})`],
      [
        exitFile('signal.txt', 'signal SIGTERM\n'),
        `the run did not exit with a code: signal SIGTERM (${join(dir, 'signal.txt')})`,
      ],
      [
        join(dir, 'absent.txt'),
        `the exit code file ${join(dir, 'absent.txt')} could not be read: ENOENT`,
      ],
    ];
    for (const [file, said] of cases) {
      const r = run('--exit-code-file', file, report, 'src/tests/a.test.ts');
      expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({ status: 1, stderr: said });
    }
  });

  it('an option given twice: usage, exit 2; a second exit code file never replaces the first', () => {
    // The first says this launch did not end; the second is an old 0.
    const current = exitFile('current-started.txt', 'started\n');
    const stale = exitFile('stale-zero.txt', '0\n');
    for (const args of [
      ['--exit-code-file', current, '--exit-code-file', stale],
      ['--no-skip', '--no-skip'],
    ]) {
      const r = run(...args, report, 'src/tests/a.test.ts');
      expect({ status: r.status, stderr: r.stderr.trim() }, JSON.stringify(args)).toEqual({
        status: 2,
        stderr: USAGE,
      });
    }
  });

  it('--exit-code-file without a file: usage, exit 2', () => {
    for (const args of [
      ['--exit-code-file'],
      ['--exit-code-file', '--no-skip', report, 'src/tests/a.test.ts'],
    ]) {
      expect(run(...args).status).toBe(2);
    }
  });

  it('a report that does not say success: true: red, with its counts', () => {
    const failedSuite = join(dir, 'failed-suite.json');
    writeFileSync(
      failedSuite,
      JSON.stringify({
        success: false,
        numFailedTestSuites: 1,
        numFailedTests: 0,
        numTotalTests: 1,
        testResults: [named('src/tests/a.test.ts', ['passed', 'one'])],
      }),
    );
    const r = run(failedSuite, 'src/tests/a.test.ts');
    expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({
      status: 1,
      stderr:
        'the report says success: false (numFailedTestSuites 1, numFailedTests 0, numTotalTests 1)',
    });
  });
});

// Each term of the command's verdict, ALONE, makes it red, and says why: a
// report that says success: true, a file named that passed a test, and one
// thing wrong. Removing any term from the final condition turns its case green.
describe('expect-tests-ran, the command: each reason to be red, alone', () => {
  const script = fileURLToPath(new URL('../expect-tests-ran.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'expect-tests-ran-terms-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const green = (...results) => ({
    success: true,
    numFailedTestSuites: 0,
    numFailedTests: 0,
    numTotalTests: results.length,
    testResults: results,
  });
  const runOn = (content, ...args) => {
    const reportPath = join(dir, `report-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(reportPath, JSON.stringify(content));
    const r = spawnSync(
      process.execPath,
      [script, ...args.map((a) => (a === '<report>' ? reportPath : a))],
      {
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  };
  const passedA = named('src/tests/a.test.ts', ['passed', 'one']);

  it('the exit code file says the run did not exit 0', () => {
    const exit = join(dir, 'exit-2.txt');
    writeFileSync(exit, '2\n');
    expect(
      runOn(green(passedA), '--exit-code-file', exit, '<report>', 'src/tests/a.test.ts'),
    ).toEqual({
      status: 1,
      stdout: '',
      stderr: `the run exited 2 (${exit})`,
    });
  });

  it('the report does not say success: true', () => {
    expect(runOn({ ...green(passedA), success: false }, '<report>', 'src/tests/a.test.ts')).toEqual(
      {
        status: 1,
        stdout: '',
        stderr:
          'the report says success: false (numFailedTestSuites 0, numFailedTests 0, numTotalTests 1)',
      },
    );
  });

  it('a test failed, in a file not named', () => {
    const other = named('src/tests/other.test.ts', ['failed', 'red']);
    expect(runOn(green(passedA, other), '<report>', 'src/tests/a.test.ts')).toEqual({
      status: 1,
      stdout: '',
      stderr: '1 failed in the report:\n  D:\\a\\repo\\apps\\cli\\src\\tests\\other.test.ts: red',
    });
  });

  it('a named file is not in the report, or passed no test', () => {
    const skippedB = named('src/tests/b.test.ts', ['skipped', 'the guard']);
    expect(
      runOn(
        green(passedA, skippedB),
        '<report>',
        'src/tests/a.test.ts',
        'src/tests/b.test.ts',
        'src/tests/c.test.ts',
      ),
    ).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'These test files ran no test, so the job proves nothing for them:\n' +
        '  src/tests/b.test.ts: no test passed (1 skipped)\n' +
        '  src/tests/c.test.ts: not in the report',
    });
  });

  it('with --no-skip, a case of a named file did not run', () => {
    const withSkip = named('src/tests/a.test.ts', ['passed', 'one'], ['skipped', 'the guard']);
    expect(runOn(green(withSkip), '--no-skip', '<report>', 'src/tests/a.test.ts')).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'These cases did not run, so the job proves nothing for them:\n' +
        '  src/tests/a.test.ts: skipped "the guard"',
    });
  });
});

// Without --exit-code-file the report IS this script's verdict (the case on a
// real vitest run below shows it): the job must then let the step that runs
// vitest fail on its exit code.
describe("expect-tests-ran: the report's own verdict, the exit code file, the command line", () => {
  it('success true: nothing to say; false: said with the counts it holds; absent or not an object: said what it is, never "undefined"', () => {
    expect(reportVerdict({ success: true })).toEqual([]);
    expect(
      reportVerdict({
        success: false,
        numFailedTestSuites: 2,
        numFailedTests: 0,
        numTotalTests: 5,
      }),
    ).toEqual([
      'the report says success: false (numFailedTestSuites 2, numFailedTests 0, numTotalTests 5)',
    ]);
    const noField =
      'the report has no success field: it is not a vitest JSON report, or it was cut short';
    const said = [
      { testResults: [] },
      {},
      null,
      [],
      42,
      'x',
      { success: 'true' },
      { success: false },
    ].map((r) => reportVerdict(r));
    expect(said).toEqual([
      [noField],
      [noField],
      [noField],
      [noField],
      [noField],
      [noField],
      ['the report says success: "true"'],
      ['the report says success: false'],
    ]);
    expect(said.flat().filter((m) => m.includes('undefined'))).toEqual([]);
    expect(reportVerdict({ numFailedTests: 3 })).toEqual([`${noField} (numFailedTests 3)`]);
  });

  it('the exit code file: only 0 is no problem', () => {
    const dir = mkdtempSync(join(tmpdir(), 'expect-tests-ran-exit-'));
    try {
      const at = (name, text) => {
        const p = join(dir, name);
        writeFileSync(p, text);
        return p;
      };
      expect(recordedExitProblem(at('a', '0\n'))).toBeNull();
      expect(recordedExitProblem(at('b', '0'))).toBeNull();
      expect(recordedExitProblem(at('c', '1\n'))).toBe(`the run exited 1 (${join(dir, 'c')})`);
      expect(recordedExitProblem(at('d', '00\n'))).toBe(`the run exited 00 (${join(dir, 'd')})`);
      expect(recordedExitProblem(at('e', 'error spawn x ENOENT\n'))).toBe(
        `the run did not exit with a code: error spawn x ENOENT (${join(dir, 'e')})`,
      );
      expect(recordedExitProblem(at('f', ''))).toBe(
        `the exit code file ${join(dir, 'f')} is empty`,
      );
      expect(recordedExitProblem(join(dir, 'none'))).toBe(
        `the exit code file ${join(dir, 'none')} could not be read: ENOENT`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the command line: options before the report, in any order; anything else is usage', () => {
    expect(parseArgs(['r.json', 'a.ts'])).toEqual({
      noSkip: false,
      exitCodeFile: null,
      reportPath: 'r.json',
      files: ['a.ts'],
    });
    const both = { noSkip: true, exitCodeFile: 'x', reportPath: 'r.json', files: ['a.ts', 'b.ts'] };
    expect(parseArgs(['--no-skip', '--exit-code-file', 'x', 'r.json', 'a.ts', 'b.ts'])).toEqual(
      both,
    );
    expect(parseArgs(['--exit-code-file', 'x', '--no-skip', 'r.json', 'a.ts', 'b.ts'])).toEqual(
      both,
    );
    for (const bad of [
      [],
      ['r.json'],
      ['--no-skip', 'r.json'],
      ['r.json', '--no-skip', 'a.ts'],
      ['--exit-code-file'],
      ['--exit-code-file', '--no-skip', 'r.json', 'a.ts'],
      ['--noskip', 'r.json', 'a.ts'],
      ['--no-skip', '--no-skip', 'r.json', 'a.ts'],
      ['--exit-code-file', 'x', '--exit-code-file', 'y', 'r.json', 'a.ts'],
    ]) {
      expect(() => parseArgs(bad), JSON.stringify(bad)).toThrow(/^Usage: /);
    }
  });
});

// The whole chain, on the real vitest of this repository: a test that passes
// and leaves a rejection nobody catches. vitest exits 1, and its report says
// every case passed and `success: true`. The report alone is green; the exit
// written by the launcher makes it red.
describe('run-recording-exit + expect-tests-ran, on a real vitest run', () => {
  const require = createRequire(import.meta.url);
  const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const script = fileURLToPath(new URL('../expect-tests-ran.mjs', import.meta.url));
  const launcher = fileURLToPath(new URL('../run-recording-exit.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'expect-tests-ran-real-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // The child vitest is a run of its own, not a worker of this one.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('VITEST') && k !== 'NODE_OPTIONS'),
  );

  const runFixture = (name, body) => {
    const root = join(dir, name);
    mkdirSync(root);
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default {};\n');
    writeFileSync(join(root, 'a.test.mjs'), body);
    const exit = join(root, 'exit.txt');
    const report = join(root, 'report.json');
    const launched = spawnSync(
      process.execPath,
      [
        launcher,
        exit,
        process.execPath,
        vitest,
        'run',
        '--root',
        root,
        '--reporter=json',
        `--outputFile=${report}`,
      ],
      { cwd: root, env, encoding: 'utf8', timeout: 120_000, windowsHide: true },
    );
    const check = (...opts) =>
      spawnSync(process.execPath, [script, ...opts, report, 'a.test.mjs'], {
        encoding: 'utf8',
        windowsHide: true,
      });
    return { launched, exit, report, check };
  };

  it('a rejection nobody catches: exit 1 recorded; the report alone says green, with the exit file red', () => {
    const r = runFixture(
      'unhandled',
      "import { it, expect } from 'vitest';\n" +
        "it('passes, and leaves a rejection nobody catches', () => {\n" +
        "  Promise.reject(new Error('left behind'));\n" +
        '  expect(1).toBe(1);\n' +
        '});\n',
    );
    expect(r.launched.status).toBe(1);
    expect(readFileSync(r.exit, 'utf8')).toBe('1\n');
    const report = JSON.parse(readFileSync(r.report, 'utf8'));
    expect({ success: report.success, failed: report.numFailedTests }).toEqual({
      success: true,
      failed: 0,
    });
    // Without --exit-code-file the report is this script's whole verdict, and
    // it is green here. Also the tripwire: the day vitest puts such errors in
    // its report, this goes red, and the header of expect-tests-ran.mjs has to
    // change with it.
    expect(r.check().status).toBe(0);
    const withExit = r.check('--exit-code-file', r.exit);
    expect({ status: withExit.status, stderr: withExit.stderr.trim() }).toEqual({
      status: 1,
      stderr: `the run exited 1 (${r.exit})`,
    });
  });

  it('a clean run: exit 0 recorded, green with the exit file', () => {
    const r = runFixture(
      'clean',
      "import { it, expect } from 'vitest';\nit('passes', () => expect(1).toBe(1));\n",
    );
    expect(r.launched.status).toBe(0);
    expect(readFileSync(r.exit, 'utf8')).toBe('0\n');
    const ok = r.check('--no-skip', '--exit-code-file', r.exit);
    expect({ status: ok.status, stdout: ok.stdout.trim() }).toEqual({
      status: 0,
      stdout:
        'Every case of the named test files ran, and none failed (1 files). The run exited 0.',
    });
  });
});

describe('run-recording-exit: what it writes, and that once written it describes this launch', () => {
  const script = fileURLToPath(new URL('../expect-tests-ran.mjs', import.meta.url));
  const launcher = fileURLToPath(new URL('../run-recording-exit.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-recording-exit-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('a command that cannot be started: "error <message>", exit 1', () => {
    const exit = join(dir, 'exit.txt');
    const missing = join(dir, 'no-such-program');
    const r = spawnSync(process.execPath, [launcher, exit, missing], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(r.status).toBe(1);
    expect(readFileSync(exit, 'utf8')).toMatch(/^error spawn .*no-such-program ENOENT\n$/);
  });

  it('the exit code of the command, passed on', () => {
    const exit = join(dir, 'exit-3.txt');
    const r = spawnSync(
      process.execPath,
      [launcher, exit, process.execPath, '-e', 'process.exit(3)'],
      { windowsHide: true },
    );
    expect({ status: r.status, written: readFileSync(exit, 'utf8') }).toEqual({
      status: 3,
      written: '3\n',
    });
  });

  // Once written, the file describes THIS launch. The command writes its pid, waits until
  // its stdin ends, then leaves an end mark. The test holds the other end of
  // that stdin. The command is over when the end mark is there or the process
  // the case holds has ended, whichever comes first: never concluded from a
  // duration.
  // A pid is written whole or not at all: into a file of its own, renamed into
  // place (SAYS_PID), and read as a strictly positive integer (`pidIn`).
  const SAYS_PID = (where) =>
    "{ const f = process.argv[1] + '" +
    where +
    "';" +
    " require('fs').writeFileSync(f + '.tmp', String(process.pid));" +
    " require('fs').renameSync(f + '.tmp', f); }";
  const WAITS =
    "const fs = require('fs');" +
    SAYS_PID('.pid') +
    'process.stdin.resume();' +
    "process.stdin.on('end', () => { fs.writeFileSync(process.argv[1] + '.ended', ''); process.exit(0); });";
  // Every command this file starts ends by itself, whatever happens to the
  // case, its launcher or the worker: WAITS when its stdin ends (the worker's
  // end closes it too), FREEZES after 1.5 s, and the two below after
  // HANG_CAP_MS. The cap is above what a case that starts one of them can
  // wait: a 20 s wait of `until`, two stop() in a row (40 s, measured under a
  // mutation), and the 60 s each case is given (TEST_TIMEOUT_MS,
  // vitest.base.ts). A command whose pid nobody ever read is then still gone
  // within that time.
  const HANG_CAP_MS = 120_000;
  // A command that answers nothing: neither its stdin nor a stop it could
  // catch. Only a kill ends it before its cap.
  const HANGS = SAYS_PID('.pid') + `setTimeout(() => {}, ${HANG_CAP_MS});`;
  // The same, saying its pid where stop() does not look: what a command that
  // never got as far as writing its pid leaves stop() to deal with.
  const HANGS_UNSAID = SAYS_PID('.elsewhere') + `setTimeout(() => {}, ${HANG_CAP_MS});`;
  // A command that does not move for 1.5 s (the whole thread blocked), then
  // leaves its end mark and exits.
  const FREEZES =
    "const fs = require('fs');" +
    SAYS_PID('.pid') +
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);' +
    "fs.writeFileSync(process.argv[1] + '.ended', '');";
  const until = async (what, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!what()) {
      if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // A command is held by a watch (packages/test-kit/src/process-watch.ts),
  // opened as soon as the case reads its pid, while its launcher still runs:
  // it is read and killed through what holds it, never by its number. On
  // Windows the command ends with its launcher and its pid is free at once,
  // handed to another process after a few hundred creations; a number read or
  // killed later could be somebody else's (#841). The launcher is held by its
  // ChildProcess.
  const watches = watchRegistry();
  afterEach(() => watches.releaseAll());
  /** The pid a command wrote at `file`, or null while it has not. */
  const pidAt = (file) => pidIn(existsSync(file) ? readFileSync(file, 'utf8') : null);
  /** The command, held, once it has said its pid (bounded wait). */
  const holdCommand = async (mark, where = '.pid') => {
    await until(() => pidAt(`${mark}${where}`) !== null);
    return watches.hold(pidAt(`${mark}${where}`));
  };
  /** How the held command ended: by its own end mark, or the process is gone. */
  const commandOver = async (mark, command) => {
    let how = null;
    await until(() => {
      if (existsSync(`${mark}.ended`)) how = 'its end mark';
      else if (!command.alive()) how = 'its pid gone';
      return how !== null;
    });
    return how;
  };

  /**
   * The launcher, started on WAITS. `holdCommand()` holds its command and
   * tells `stop()` about it. `stop()` leaves nothing behind whatever the case
   * did: it ends the command's stdin, kills the launcher if it still runs, kills
   * the held command and waits for its end, then waits, bounded, for the
   * launcher's end. A command never held (it never said its pid, or the case
   * failed first): on Windows it ends with its launcher (measured, the
   * `[measure]` line); on POSIX it outlives it and is killed by its number.
   */
  const startLauncher = (exit, mark, command = WAITS, nodeOptions = []) => {
    const child = spawn(
      process.execPath,
      [...nodeOptions, launcher, exit, process.execPath, '-e', command, mark],
      { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
    );
    let ended = null;
    let held = null;
    child.once('exit', (code, signal) => {
      ended = { code, signal };
    });
    child.stdin.on('error', () => {});
    return {
      child,
      ended: () => ended,
      holdCommand: async () => {
        held = await holdCommand(mark);
        return held;
      },
      waitEnd: async () => {
        await until(() => ended !== null);
        return ended;
      },
      stop: async () => {
        child.stdin.end();
        if (ended === null) child.kill('SIGKILL');
        if (held !== null) {
          held.kill('SIGKILL');
          await until(() => !held.alive());
        } else if (process.platform !== 'win32') {
          const pid = pidAt(`${mark}.pid`);
          if (pid !== null && probe(pid)) {
            // kill-by-pid: POSIX only, where a pid is handed out again only after the whole range (process-watch.ts); the command was never held
            process.kill(pid, 'SIGKILL');
            await until(() => !probe(pid));
          }
        }
        await until(() => ended !== null);
      },
    };
  };
  /** POSIX only, for a command never held: does its number still name a process. */
  const probe = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  };

  it('a command frozen longer than a second is not taken as over: it is over at its end mark', async () => {
    const mark = join(dir, 'frozen-command');
    const child = spawn(process.execPath, ['-e', FREEZES, mark], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      const command = await holdCommand(mark);
      const started = Date.now();
      const how = await commandOver(mark, command);
      expect({ how, waitedPastTheFreeze: Date.now() - started >= 1_000 }).toEqual({
        how: 'its end mark',
        waitedPastTheFreeze: true,
      });
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('stop() after a case that went wrong: neither the launcher nor its command runs on', async () => {
    const exit = join(dir, 'left.txt');
    const mark = join(dir, 'left-command');
    const l = startLauncher(exit, mark, HANGS);
    try {
      const command = await l.holdCommand();
      // What a failed assertion leaves: both running, nothing ended.
      expect({ launcherRuns: l.ended() === null, commandRuns: command.alive() }).toEqual({
        launcherRuns: true,
        commandRuns: true,
      });
      await l.stop();
      expect({ launcherRuns: l.ended() === null, commandRuns: command.alive() }).toEqual({
        launcherRuns: false,
        commandRuns: false,
      });
    } finally {
      // A second stop() after the first: it has nothing left to do, and returns.
      await l.stop();
    }
  });

  it('stop() when the command never said its pid where stop() looks: the launcher is ended within the bound', async () => {
    const exit = join(dir, 'unsaid.txt');
    const mark = join(dir, 'unsaid-command');
    const l = startLauncher(exit, mark, HANGS_UNSAID);
    // The case holds the command itself, stop() does not know it, and the
    // case ends it in the finally, after the launcher.
    let command = null;
    try {
      command = await holdCommand(mark, '.elsewhere');
      await l.stop();
      expect(l.ended()).not.toBeNull();
    } finally {
      try {
        await l.stop();
      } finally {
        if (command !== null) {
          command.kill('SIGKILL');
          await until(() => !command.alive());
        }
      }
    }
  });

  it('while the command runs, the file holds the start state; when it ends, its code', async () => {
    const exit = join(dir, 'running.txt');
    writeFileSync(exit, '7\n'); // what an earlier launch on the same path left
    const mark = join(dir, 'running-command');
    const l = startLauncher(exit, mark);
    try {
      await l.holdCommand();
      expect(readFileSync(exit, 'utf8')).toBe('started\n');
      l.child.stdin.end();
      expect(await l.waitEnd()).toEqual({ code: 0, signal: null });
      expect(readFileSync(exit, 'utf8')).toBe('0\n');
    } finally {
      await l.stop();
    }
  });

  it('a launch cut before its command ends (SIGKILL, which nothing catches): the 0 of an earlier launch is gone, "started" says it, and the check is red citing it', async () => {
    const exit = join(dir, 'cut.txt');
    writeFileSync(exit, '0\n'); // what an earlier launch on the same path left
    const mark = join(dir, 'cut-command');
    const l = startLauncher(exit, mark);
    try {
      const command = await l.holdCommand();

      // The launcher is cut (a time bound, a cancellation), not the command.
      l.child.kill('SIGKILL');
      await l.waitEnd();
      l.child.stdin.end();
      const how = await commandOver(mark, command);
      // A measure, not a verdict: on POSIX the command outlives its launcher
      // and ends when its stdin does; on Windows it is expected to end with
      // the launcher (libuv's job object). Printed for the record.
      console.log(
        `[measure] ${process.platform}: after the launcher was killed, the command ended by ${how}`,
      );
      expect(readFileSync(exit, 'utf8')).toBe('started\n');

      const report = join(dir, 'cut-report.json');
      writeFileSync(
        report,
        JSON.stringify({
          success: true,
          numFailedTestSuites: 0,
          numFailedTests: 0,
          numTotalTests: 1,
          testResults: [named('src/tests/a.test.ts', ['passed', 'one'])],
        }),
      );
      const check = spawnSync(
        process.execPath,
        [script, '--exit-code-file', exit, report, 'src/tests/a.test.ts'],
        { encoding: 'utf8', windowsHide: true },
      );
      expect({ status: check.status, said: check.stderr.split(/\r?\n/)[0] }).toEqual({
        status: 1,
        said: `the run did not exit with a code: started (${exit})`,
      });
    } finally {
      await l.stop();
    }
  });

  // POSIX only: on Windows, kill() of a process is TerminateProcess, which
  // nothing receives, so there is no stop for the launcher to pass on.
  describe.skipIf(process.platform === 'win32')(
    'a stop asked of the launcher is passed to its command (POSIX signals: none reaches a Windows process through kill, not run there)',
    () => {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        it(`${signal} to the launcher: the command ends by it, the file says so, the launcher exits 1`, async () => {
          const exit = join(dir, `passed-${signal}.txt`);
          const mark = join(dir, `passed-${signal}-command`);
          const l = startLauncher(exit, mark);
          try {
            const command = await l.holdCommand();
            l.child.kill(signal);
            const end = await l.waitEnd();
            expect({
              launcher: end,
              written: readFileSync(exit, 'utf8'),
              commandAlive: command.alive(),
            }).toEqual({
              launcher: { code: 1, signal: null },
              written: `signal ${signal}\n`,
              commandAlive: false,
            });
          } finally {
            await l.stop();
          }
        });
      }
    },
  );

  // POSIX only, like the describe above: the stops these cases send are
  // signals only there. What Windows does with them is the next describe.
  describe.skipIf(process.platform === 'win32')(
    "a stop is the command's to answer, from the launcher's first lines to its end (POSIX: skipped on Windows, where a stop from another process is not a signal)",
    () => {
      it('a stop that arrives right after the command was started: passed on, never the end of the launcher alone', async () => {
        // The launcher is held still right after its command was started: a
        // module loaded before it (`--import`) wraps `spawn`, leaves a mark
        // once the real `spawn` returned, and waits, bounded, for the case to
        // allow it on. The stop is sent inside that window: whatever the
        // launcher has not set up by then is not there when the stop comes.
        // The module says whether it held the window until the case allowed
        // it on, or let the launcher go at its deadline; a window it did not
        // hold proves nothing, and the case is red saying so.
        const exit = join(dir, 'early-stop.txt');
        const mark = join(dir, 'early-stop-command');
        const holdAfterSpawn = join(dir, 'hold-after-spawn.mjs');
        writeFileSync(
          holdAfterSpawn,
          "import childProcess from 'node:child_process';\n" +
            "import { existsSync, writeFileSync } from 'node:fs';\n" +
            "import { syncBuiltinESMExports } from 'node:module';\n" +
            `const mark = ${JSON.stringify(mark)};\n` +
            'const realSpawn = childProcess.spawn;\n' +
            'childProcess.spawn = function (...args) {\n' +
            '  const started = realSpawn.apply(this, args);\n' +
            "  writeFileSync(mark + '.spawned', '');\n" +
            '  const cell = new Int32Array(new SharedArrayBuffer(4));\n' +
            '  const deadline = Date.now() + 20000;\n' +
            "  while (!existsSync(mark + '.go') && Date.now() < deadline) Atomics.wait(cell, 0, 0, 20);\n" +
            "  writeFileSync(mark + '.window', existsSync(mark + '.go') ? 'held until the case allowed it on' : 'not held: its deadline came first');\n" +
            '  return started;\n' +
            '};\n' +
            'syncBuiltinESMExports();\n',
        );
        const l = startLauncher(exit, mark, WAITS, [
          '--import',
          pathToFileURL(holdAfterSpawn).href,
        ]);
        try {
          await until(() => existsSync(`${mark}.spawned`));
          const command = await l.holdCommand();
          l.child.kill('SIGTERM');
          writeFileSync(`${mark}.go`, '');
          const launcher = await l.waitEnd();
          const windowHeld = existsSync(`${mark}.window`)
            ? readFileSync(`${mark}.window`, 'utf8')
            : 'not said: the launcher ended inside it';
          expect({ windowHeld, launcher, written: readFileSync(exit, 'utf8') }).toEqual({
            windowHeld: 'held until the case allowed it on',
            launcher: { code: 1, signal: null },
            written: 'signal SIGTERM\n',
          });
          expect(await commandOver(mark, command)).toBe('its pid gone');
        } finally {
          await l.stop();
        }
      });

      it('a command that takes the stop and goes on: the launcher waits for it, adds no delay, and says the code it ends with', async () => {
        const exit = join(dir, 'stop-ignored.txt');
        const mark = join(dir, 'stop-ignored-command');
        const TAKES_THE_STOP_AND_GOES_ON =
          "const fs = require('fs');" +
          SAYS_PID('.pid') +
          "process.on('SIGTERM', () => fs.writeFileSync(process.argv[1] + '.stop-taken', ''));" +
          'process.stdin.resume();' +
          "process.stdin.on('end', () => { fs.writeFileSync(process.argv[1] + '.ended', ''); process.exit(5); });";
        const l = startLauncher(exit, mark, TAKES_THE_STOP_AND_GOES_ON);
        try {
          const command = await l.holdCommand();
          l.child.kill('SIGTERM');
          await until(() => existsSync(`${mark}.stop-taken`));
          // The command has the stop, and goes on: so does its launcher.
          expect({
            launcherRuns: l.ended() === null,
            commandRuns: command.alive(),
            written: readFileSync(exit, 'utf8'),
          }).toEqual({ launcherRuns: true, commandRuns: true, written: 'started\n' });
          // It ends when it chooses to, and that is what the file says.
          l.child.stdin.end();
          expect({ launcher: await l.waitEnd(), written: readFileSync(exit, 'utf8') }).toEqual({
            launcher: { code: 5, signal: null },
            written: '5\n',
          });
        } finally {
          await l.stop();
        }
      });
    },
  );

  // Windows only: there a stop sent by another process is not a signal. Node
  // 24 documents `subprocess.kill()` there as: "'SIGKILL', 'SIGTERM', 'SIGINT'
  // and 'SIGQUIT' terminate the process forcefully and abruptly (similar to
  // 'SIGKILL'); any other signal whose name is known on Windows (such as
  // 'SIGHUP') does the same." The launcher's handlers never run. Each name the
  // launcher listens for is sent, and what the runner answered is printed.
  describe.runIf(process.platform === 'win32')(
    'a stop sent to the launcher by another process ends it at once, like SIGKILL (Windows: skipped on POSIX, where it is a signal, above)',
    () => {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        it(`kill('${signal}') on the launcher: it ends, "started" stays, its command ends with it`, async () => {
          const exit = join(dir, `cut-by-${signal}.txt`);
          const mark = join(dir, `cut-by-${signal}-command`);
          const l = startLauncher(exit, mark);
          try {
            const command = await l.holdCommand();
            const sent = l.child.kill(signal);
            const end = await l.waitEnd();
            const how = await commandOver(mark, command);
            console.log(
              `[measure] win32: kill('${signal}') on the launcher returned ${sent}; it ended with code ${end.code}, signal ${end.signal}; its command ended by ${how}`,
            );
            expect({
              sent,
              endedWithoutACode: end.code === null,
              written: readFileSync(exit, 'utf8'),
              commandOver: how,
            }).toEqual({
              sent: true,
              endedWithoutACode: true,
              written: 'started\n',
              commandOver: 'its pid gone',
            });
          } finally {
            await l.stop();
          }
        });
      }
    },
  );

  it('a file that cannot be written: exit 1, said, and the command never runs', () => {
    const exit = join(dir, 'no-such-folder', 'exit.txt');
    const mark = join(dir, 'ran-anyway');
    const r = spawnSync(
      process.execPath,
      [
        launcher,
        exit,
        process.execPath,
        '-e',
        "require('fs').writeFileSync(process.argv[1], '')",
        mark,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    expect({ status: r.status, stderr: r.stderr.trim(), ran: existsSync(mark) }).toEqual({
      status: 1,
      stderr: `run-recording-exit: ${exit} could not be written (ENOENT); ${process.execPath} was not started`,
      ran: false,
    });
  });

  it('no command: usage, exit 2, nothing written', () => {
    const exit = join(dir, 'never.txt');
    const r = spawnSync(process.execPath, [launcher, exit], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect({ status: r.status, stderr: r.stderr.trim(), written: existsSync(exit) }).toEqual({
      status: 2,
      stderr: 'Usage: run-recording-exit.mjs <file> <command> [arguments...]',
      written: false,
    });
  });
});
