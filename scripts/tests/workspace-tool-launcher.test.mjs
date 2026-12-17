// workspace-tool-launcher.test.mjs — no workflow starts a tool of the workspace
// through `npx` / `npm exec` (the `sandbox-windows` job, 2026-12-17).
//
// The first block proves the detector on small workflows, among them the forms
// that would let a first, naive version through (a launcher behind `timeout`,
// inside `$( )`, folded onto one line) and the ones it must not flag (a
// comment, an `echo`, the npm under test). The second applies it to the REAL
// workflows, so an `npx vitest` coming back fails here and names file and line.
//
// Run from the repo root: pnpm test:scripts

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { describeLauncher, findWorkspaceToolLaunchers } from '../lib/workspace-tool-launcher.mjs';

const WORKFLOWS = join(
  resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'),
  '.github',
  'workflows',
);

const wf = (...lines) => lines.join('\n') + '\n';
const tools = (text) => findWorkspaceToolLaunchers(text).map((f) => `${f.launcher} ${f.tool}`);

describe('findWorkspaceToolLaunchers', () => {
  it('names the launcher and the tool of a workspace tool started through npx', () => {
    const text = wf(
      'jobs:',
      '  a:',
      '    steps:',
      '      - name: Sandbox suites',
      '        run: >-',
      '          npx vitest run',
      '          packages/sandbox',
    );
    const found = findWorkspaceToolLaunchers(text);
    expect(found.map(({ step, launcher, tool }) => ({ step, launcher, tool }))).toEqual([
      { step: 'Sandbox suites', launcher: 'npx', tool: 'vitest' },
    ]);
    expect(describeLauncher('ci.yml', found[0])).toContain('pnpm exec vitest');
  });

  it('reads `npm exec` and `npm x`, which are the same launcher', () => {
    const text = wf(
      'jobs:',
      '  a:',
      '    steps:',
      '      - run: npm exec -- vitest run',
      '      - run: npm x playwright test',
    );
    expect(tools(text)).toEqual(['npm exec vitest', 'npm exec playwright']);
  });

  it('reads a launcher behind a wrapper, a subshell or a substitution (no fail-open)', () => {
    const text = wf(
      'jobs:',
      '  a:',
      '    steps:',
      '      - run: |',
      '          if (cd "$d" && timeout 900 npx vitest run --coverage); then echo ok; fi',
      '          time npx playwright test',
      '          v=$(npx tsc --version)',
      '          echo "$(npx eslint --version)"',
      '          cd x && env CI=1 npx -y turbo run build',
    );
    expect(tools(text)).toEqual([
      'npx vitest',
      'npx playwright',
      'npx tsc',
      'npx eslint',
      'npx turbo',
    ]);
  });

  it('lets the npm under test through: that one is fetched from the registry on purpose', () => {
    const text = wf(
      'jobs:',
      '  a:',
      '    steps:',
      '      - run: npx -y --no-audit --no-fund npm@11.20.0 --version',
      '      - run: npx npm@latest install -g pnpm',
    );
    expect(tools(text)).toEqual([]);
  });

  it('does not read a comment, a quoted mention, a name or a `with:` (no false red)', () => {
    const text = wf(
      '# npx vitest was here',
      'jobs:',
      '  a:',
      '    steps:',
      '      - name: "ex npx vitest"',
      '        run: |',
      '          # npx vitest run',
      '          echo "migrated off npx vitest"',
      "          echo 'npx playwright'",
      '          pnpm exec vitest run',
      '          pnpm dlx cowsay hi',
      '      - uses: actions/checkout@v5',
      '        with:',
      '          path: npx vitest',
    );
    expect(tools(text)).toEqual([]);
  });

  it('does not take pnpm or a path that merely contains the word (no false red)', () => {
    const text = wf(
      'jobs:',
      '  a:',
      '    steps:',
      '      - run: |',
      '          pnpx cowsay hi',
      '          node scripts/npx-guard.mjs',
      '          ls ./npx',
    );
    expect(tools(text)).toEqual([]);
  });

  it('refuses a run composed at run time instead of waving it through', () => {
    const text = wf('jobs:', '  a:', '    steps:', '      - run: 42');
    expect(tools(text)).toEqual(['run 42']);
  });

  it('refuses a file that is not YAML', () => {
    expect(() => findWorkspaceToolLaunchers('jobs: [unclosed')).toThrow(/not a valid YAML/);
  });
});

describe('the workflows of this repository', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it('read at least the workflows that exist', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'qa.yml']));
  });

  it.each(files)('%s starts no workspace tool through npx or `npm exec`', (file) => {
    const found = findWorkspaceToolLaunchers(readFileSync(join(WORKFLOWS, file), 'utf-8'));
    expect(found.map((f) => describeLauncher(file, f))).toEqual([]);
  });
});
