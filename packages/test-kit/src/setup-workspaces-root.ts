// setup-workspaces-root.ts — vitest setupFile, for the root config and apps/runner's.
//
// Points the workspaces root (packages/tools file-ops/workspaces-root.ts) at a
// folder of the test file's own profile so suites that drive executeJob /
// channel handlers with synthetic entity ids never mkdir under the developer's
// real ~/.nodalai/workspaces. Before this guard, every gauntlet run leaked
// empty `<uuid>/shared` dirs into the real home directory (5k+ accumulated
// over a month).
//
// IN THE PROFILE (profile-guard.ts). The three roots below live in the profile
// the base gives each test file, and go with it when the file ends. They were
// `mkdtemp` folders of the temporary directory that nothing removed: about
// 345,000 empty ones had piled up on one development machine since July. They
// are set whatever the shell says, like the profile itself: a developer's own
// roots are never a test's.

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { TEST_PROFILE_PREFIX } from './profile-guard';

const profile = homedir();
if (!basename(profile).startsWith(TEST_PROFILE_PREFIX)) {
  throw new Error(
    `setup-workspaces-root: the profile is ${profile}, not a test profile: the base's profile setup did not run first (vitest.base.ts).`,
  );
}

/** A folder of this test file's profile, created empty. */
function inProfile(name: string): string {
  const dir = join(profile, name);
  mkdirSync(dir);
  return dir;
}

process.env['NODALAI_WORKSPACES_ROOT'] = inProfile('test-workspaces');

// Same guard for the tool caches (#628, @nodal-agents/sandbox policy.ts): every
// command the shell engine runs gets npm_config_cache, PIP_CACHE_DIR… pointed
// at this root, and a suite that runs `npm install` must not fill the real
// ~/.nodalai/tool-cache.
process.env['NODALAI_TOOL_CACHE_ROOT'] = inProfile('test-tool-cache');

// And for the sandbox's own scripts (the job host, the MXC broker): written
// where Nodal keeps them, so a test run writes them to its profile instead.
process.env['NODALAI_SANDBOX_DIR'] = inProfile('test-sandbox');

// Nodal's own ports, which the sandbox's proxy regime refuses (#628, P2-3:
// `nodalDeniedEndpoints` now FAILS LOUD when they are missing — never denies
// fewer in silence). In production the runner always sets them (apps/cli
// env.ts); so must the test harness, or on a machine where the OS sandbox is
// available (the owner's, under release:check) every confined command would be
// refused for want of this config. Notional values: no test reads them
// expecting the real test database (spinUpTestDb hands back a db handle, not an
// env var). A suite that needs specific ports (sandbox-proxy-windows) overrides
// them, since this is `??=`. The database URL carries a password, as the
// runner's always does: the sandbox refuses a local database reached without
// one (#1243, `databasePasswordCheck`).
process.env['PORT'] ??= '3001';
process.env['WEB_PORT'] ??= '3000';
process.env['DATABASE_URL'] ??= 'postgres://nodal:notional-test-password@127.0.0.1:25432/nodal';
