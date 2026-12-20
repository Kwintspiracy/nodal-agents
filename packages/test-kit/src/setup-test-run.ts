// setup-test-run.ts — vitest globalSetup of EVERY package (vitest.base.ts): the
// run's folder, where each test file's profile lives, removed when the run ends
// with what a worker that never finished left in it (test-run-dir.ts says why).
//
// It runs in vitest's main process, before any worker is started: the workers
// inherit the variable it sets.

import { openTestRun } from './test-run-dir';

export default function setup(): () => void {
  const run = openTestRun();
  return () => {
    const left = run.close();
    if (left.length > 0) {
      // Un worker qui n'a pas fini : vitest l'a déjà dit en échec. Cette ligne
      // dit ce qui a été retiré à sa place.
      console.error(
        `TEST_RUN_LEFTOVERS_REMOVED: ${left.length} entr${left.length === 1 ? 'y' : 'ies'} left in the run folder by workers that did not finish, removed with it: ${left.join(', ')}`,
      );
    }
  };
}
