// setup-stop-sandbox-work.ts — vitest setupFile of EVERY package
// (vitest.base.ts), right after the profile: a test file ends the way the
// runner stops, its job scopes closed and its sandbox backends released, as a
// test stops what it starts (held-sandbox-work.ts says why). Anything a
// release could not stop fails the file.
//
// The profile's own removal is registered BEFORE this hook, so it runs AFTER
// it (vitest runs `afterAll` hooks in reverse order): nothing of the sandbox
// holds the profile by the time it is removed.

import { afterAll } from 'vitest';
import { _stopSandboxWorkForTests } from './held-sandbox-work';

afterAll(() => _stopSandboxWorkForTests());
