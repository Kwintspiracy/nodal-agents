// setup-nodal-home.ts — vitest setupFile of EVERY package (vitest.base.ts):
// each test file runs with a Nodal folder of its own, removed after it
// (nodal-home-guard.ts says why).

import { afterAll } from 'vitest';
import { isolateNodalHome } from './nodal-home-guard';

const home = isolateNodalHome();
afterAll(() => home.remove());
