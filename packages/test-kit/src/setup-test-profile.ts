// setup-test-profile.ts — vitest setupFile of EVERY package (vitest.base.ts):
// each test file runs in a profile of its own, removed after it
// (profile-guard.ts says why).

import { afterAll } from 'vitest';
import { isolateProfile } from './profile-guard';

const profile = isolateProfile();
afterAll(() => profile.remove());
