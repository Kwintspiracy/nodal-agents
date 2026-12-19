// expect-tests-ran.test.mjs — the step that makes a filtered job red when a
// named test file ran no test.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { casesThatDidNotRun, filesThatRanNothing, whatFailed } from '../expect-tests-ran.mjs';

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
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const report = join(dir, 'report.json');
  writeFileSync(
    report,
    JSON.stringify({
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

  it('no file named: usage, exit 2', () => {
    const r = run('--no-skip', report);
    expect({ status: r.status, stderr: r.stderr.trim() }).toEqual({
      status: 2,
      stderr: 'Usage: expect-tests-ran.mjs [--no-skip] <report.json> <test file>...',
    });
  });
});
