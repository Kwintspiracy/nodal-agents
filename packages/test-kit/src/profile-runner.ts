// profile-runner.ts — the test runner of EVERY package (vitest.base.ts): vitest's
// own, plus the removal of the profiles the worker's files were given
// (profile-guard.ts).
//
// A runner, not an `afterAll`: vitest calls no hook of a file whose cases are
// all skipped, nor of a file whose import throws, and their profiles stayed
// in the temporary directory, one per such file (measure of 20/12).
//
// Two moments, one removal:
// - a file that ran: once its own hooks are done (`onAfterRunSuite` of the
//   file), before its result is sent. A removal that fails FAILS that file,
//   with TEST_PROFILE_NOT_REMOVED, like any error of its own;
// - a file whose hooks did not run (every case skipped, or its import threw):
//   once the worker has run its files (`onAfterRunFiles`). Its result is sent
//   by then, so a removal that fails is thrown: vitest reports it as an error
//   of the run, which fails.

import type { RunnerTestFile, RunnerTestSuite } from 'vitest';
import { VitestTestRunner } from 'vitest/runners';
import { removeHeldProfiles } from './profile-guard';

export default class ProfileRunner extends VitestTestRunner {
  override async onAfterRunSuite(suite: RunnerTestSuite): Promise<void> {
    await super.onAfterRunSuite(suite);
    if (suite.file !== (suite as RunnerTestFile)) return;
    try {
      removeHeldProfiles();
    } catch (err) {
      const error = err as Error;
      suite.result ??= { state: 'fail' };
      suite.result.state = 'fail';
      (suite.result.errors ??= []).push({
        name: error.name,
        message: error.message,
        stack: error.stack,
      });
    }
  }

  override onAfterRunFiles(): void {
    super.onAfterRunFiles();
    removeHeldProfiles();
  }
}
