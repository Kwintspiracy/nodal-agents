// setup-test-profile.ts — vitest setupFile of EVERY package (vitest.base.ts):
// each test file runs in a profile of its own (profile-guard.ts says why),
// held from here and removed by the base's test runner (profile-runner.ts)
// once the file is done, whatever happened to its cases.

import { holdProfile, isolateProfile } from './profile-guard';

holdProfile(isolateProfile());
