// shared-tmpdir.ts — the temporary directory of the whole test run.
//
// Each test file's temporary directory is a folder of its own profile, removed
// with it (profile-guard.ts): `os.tmpdir()`, in a test file, is that folder.
// A few things are shared by every file of a run, and by runs side by side on
// one machine: the lock and the registry of the Postgres clusters, the port
// reservations. They live in the run's temporary directory, the one vitest's
// main process had, passed to the test files by the base of every vitest
// config (vitest.base.ts) like the installation's ports. Outside vitest
// (scripts), the variable is not set and the temporary directory is the
// process's own: the same folder.

import { tmpdir } from 'node:os';

/** The variable the base passes the run's temporary directory in. */
export const SHARED_TMPDIR_ENV = 'NODAL_TEST_SHARED_TMPDIR';

/** The temporary directory shared by every file of the run. */
export function sharedTmpdir(env: NodeJS.ProcessEnv = process.env): string {
  return env[SHARED_TMPDIR_ENV] || tmpdir();
}
