// expect-tests-ran.test.mjs — the step that makes a filtered job red when a
// named test file ran no test.

import { describe, expect, it } from 'vitest';
import { filesThatRanNothing, whatFailed } from '../expect-tests-ran.mjs';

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
