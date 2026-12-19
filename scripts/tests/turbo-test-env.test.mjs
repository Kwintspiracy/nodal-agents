// turbo-test-env.test.mjs — the `test` task passes through what a real
// process-table read needs on Windows (issue #1056), and the variable that
// says a real embedded cluster is required (#1258).
//
// The first block proves the check on small configurations; the second applies
// it to the REAL turbo.json, so removing the variable fails here, naming it and
// the CI run that measured why.
//
// Run from the repo root: pnpm test:scripts

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  checkTestTaskEnv,
  describeTestEnvFinding,
  EVIDENCE_RUN,
  REQUIRED_TEST_ENV,
} from '../lib/turbo-test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const withTest = (passThroughEnv) => ({ tasks: { test: { passThroughEnv } } });
/** Every required variable but the process-table one. */
const OTHERS = REQUIRED_TEST_ENV.filter((n) => n !== 'PSModuleAnalysisCachePath');

describe('checkTestTaskEnv', () => {
  it('accepts a test task that passes the analysis cache path through', () => {
    expect(
      checkTestTaskEnv(withTest(['OS', 'PSModuleAnalysisCachePath', 'NODAL_REAL_POSTGRES'])),
    ).toEqual({ ok: true });
  });

  it('names each variable that is missing, and what is lost without it', () => {
    const result = checkTestTaskEnv(withTest(['OS', 'PUBLIC']));
    expect(result).toMatchObject({
      ok: false,
      missing: ['PSModuleAnalysisCachePath', 'NODAL_REAL_POSTGRES'],
    });
    const said = describeTestEnvFinding(result);
    expect([
      said.includes('PSModuleAnalysisCachePath: '),
      said.includes(`run ${EVIDENCE_RUN}`),
      said.includes('NODAL_REAL_POSTGRES: '),
      said.includes('apps/cli/src/tests/cluster-probe.ts'),
    ]).toEqual([true, true, true, true]);
    expect(checkTestTaskEnv(withTest(['PSModuleAnalysisCachePath']))).toMatchObject({
      ok: false,
      missing: ['NODAL_REAL_POSTGRES'],
    });
  });

  it('reads names case-insensitively, as Windows does', () => {
    expect(
      checkTestTaskEnv(withTest(['PSMODULEANALYSISCACHEPATH', 'nodal_real_postgres'])),
    ).toEqual({ ok: true });
  });

  it('follows turbo wildcards and exclusions', () => {
    expect(checkTestTaskEnv(withTest(['PSModuleAnalysis*', 'NODAL_REAL_*']))).toEqual({
      ok: true,
    });
    expect(
      checkTestTaskEnv(withTest(['PSModuleAnalysis*', '!PSModuleAnalysisCachePath', ...OTHERS])),
    ).toMatchObject({ ok: false, missing: ['PSModuleAnalysisCachePath'] });
  });

  it('refuses a configuration it cannot judge, never waves it through', () => {
    expect(checkTestTaskEnv({ tasks: {} })).toMatchObject({
      ok: false,
      why: expect.stringContaining('no `tasks.test`'),
    });
    expect(checkTestTaskEnv(withTest('PSModuleAnalysisCachePath'))).toMatchObject({ ok: false });
    expect(checkTestTaskEnv({ tasks: { test: {} } })).toMatchObject({
      ok: false,
      missing: [...REQUIRED_TEST_ENV],
    });
  });

  it('does not count the global list: the test task carries it itself', () => {
    const turbo = {
      globalPassThroughEnv: ['PSModuleAnalysisCachePath'],
      tasks: { test: { passThroughEnv: ['OS'] } },
    };
    expect(checkTestTaskEnv(turbo)).toMatchObject({ ok: false, missing: [...REQUIRED_TEST_ENV] });
  });
});

describe('the real turbo.json', () => {
  it('passes every required variable through to `test`', () => {
    const turbo = JSON.parse(readFileSync(join(ROOT, 'turbo.json'), 'utf8'));
    const result = checkTestTaskEnv(turbo);
    expect(result, describeTestEnvFinding(result)).toEqual({ ok: true });
  });
});
