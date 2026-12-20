// render-noguard.config.ts — MEASURE ONLY (branch measure/test-profile-guard,
// never merged), for render-ab.mjs. The config of packages/page-render as main
// has it WITHOUT the test guard: main's vitest.base.ts, line for line (globals,
// node environment, the exclusions, the 60 s time-outs, the forks pool that
// says how a worker died), and nothing of the guard (no run folder, no profile
// per file, no sandbox stop, no profile runner). page-render's own setup file
// (the workspaces roots) is left out too: render.test.ts opens none of them,
// and the guard's version of it refuses a profile that is not a test profile.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { exitReportingForks } from '../../../packages/test-kit/src/vitest-worker-exit.ts';

export default defineConfig({
  root: fileURLToPath(new URL('../../../packages/page-render/', import.meta.url)),
  test: {
    globals: true,
    environment: 'node',
    exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.turbo/**', '**/.claude/**'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: exitReportingForks({}),
  },
});
