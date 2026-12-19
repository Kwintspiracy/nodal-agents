// expect-tests-ran.test.mjs — the step that makes a filtered job red when a
// named test file ran no test.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  casesThatDidNotRun,
  filesThatRanNothing,
  parseArgs,
  recordedExitProblem,
  reportVerdict,
  whatFailed,
} from '../expect-tests-ran.mjs';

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

  it('only failed tests: no test passed, said with the count', () => {
    const report = { testResults: [file('src/tests/a.test.ts', 'failed')] };
    expect(filesThatRanNothing(report, ['src/tests/a.test.ts'])).toEqual([
      'src/tests/a.test.ts: no test passed (1 failed)',
    ]);
  });
});

describe('expect-tests-ran: a report is the verdict when the exit code cannot be read', () => {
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

describe('expect-tests-ran: the report is never the verdict alone', () => {
  it('success true: nothing to say; false: said with its counts; absent: red too', () => {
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
    expect(reportVerdict({ testResults: [] })).toEqual([
      'the report has no success field (numFailedTestSuites undefined, numFailedTests undefined, numTotalTests undefined)',
    ]);
    expect(reportVerdict(null)).toEqual([
      'the report has no success field (numFailedTestSuites undefined, numFailedTests undefined, numTotalTests undefined)',
    ]);
    expect(reportVerdict({ success: 'true' })).toEqual([
      'the report says success: "true" (numFailedTestSuites undefined, numFailedTests undefined, numTotalTests undefined)',
    ]);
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
    // The tripwire: the day vitest puts such errors in its report, this goes
    // red, and the header of expect-tests-ran.mjs has to change with it.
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

describe('run-recording-exit: what it writes, and that it describes this launch', () => {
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

  // The file describes THIS launch. A command that beats (rewrites its mark
  // every 100 ms) until its stdin ends, then leaves an end mark. The test holds
  // the other end of that stdin, so it ends the command once the launcher is
  // cut. On Windows the command does not outlive the launcher at all: libuv
  // puts a child it does not detach in a job that is killed with its parent.
  // Either way the command is over when the end mark is there or the beat has
  // stopped.
  const WAITS =
    "const fs = require('fs');" +
    "const beat = () => fs.writeFileSync(process.argv[1] + '.running', String(Date.now()));" +
    'beat(); setInterval(beat, 100);' +
    'process.stdin.resume();' +
    "process.stdin.on('end', () => { fs.writeFileSync(process.argv[1] + '.ended', ''); process.exit(0); });";
  const until = async (what, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!what()) {
      if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const commandOver = async (mark) => {
    let last = readFileSync(`${mark}.running`, 'utf8');
    let stillFor = 0;
    await until(() => {
      if (existsSync(`${mark}.ended`)) return true;
      const now = readFileSync(`${mark}.running`, 'utf8');
      stillFor = now === last ? stillFor + 1 : 0;
      last = now;
      return stillFor >= 20; // one second without a beat
    });
  };

  it('while the command runs, the file holds the start state; when it ends, its code', async () => {
    const exit = join(dir, 'running.txt');
    writeFileSync(exit, '7\n'); // what an earlier launch on the same path left
    const mark = join(dir, 'running-command');
    const launched = spawn(
      process.execPath,
      [launcher, exit, process.execPath, '-e', WAITS, mark],
      {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    const launcherEnded = new Promise((r) => launched.once('exit', r));
    await until(() => existsSync(`${mark}.running`));
    expect(readFileSync(exit, 'utf8')).toBe('started\n');
    launched.stdin.end();
    expect(await launcherEnded).toBe(0);
    expect(readFileSync(exit, 'utf8')).toBe('0\n');
  });

  it('a launch cut before its command ends: the 0 of an earlier launch is gone, "started" says it, and the check is red citing it', async () => {
    const exit = join(dir, 'cut.txt');
    writeFileSync(exit, '0\n'); // what an earlier launch on the same path left
    const mark = join(dir, 'cut-command');
    const launched = spawn(
      process.execPath,
      [launcher, exit, process.execPath, '-e', WAITS, mark],
      { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
    );
    const launcherEnded = new Promise((r) => launched.once('exit', r));
    await until(() => existsSync(`${mark}.running`));

    // The launcher is cut (a time bound, a cancellation), not the command.
    launched.kill('SIGKILL');
    await launcherEnded;
    launched.stdin.end();
    await commandOver(mark);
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
  });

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
