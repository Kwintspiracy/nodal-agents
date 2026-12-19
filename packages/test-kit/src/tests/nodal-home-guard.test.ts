// nodal-home-guard.test.ts — no test process resolves the Nodal folder of the
// person running it (nodal-home-guard.ts). The base of every package's config
// puts the guard in place (vitest-base.test.ts proves every package merges
// that base first); this file proves the guard is there and what it does.

import { describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TEST_NODAL_HOME_PREFIX, isolateNodalHome } from '../nodal-home-guard';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');

describe('every test process has a Nodal folder of its own, never the default one', () => {
  it('in this test process, NODALAI_HOME is a new folder in the temporary directory, not the default folder under the profile', () => {
    const dir = process.env['NODALAI_HOME'];
    expect(dir).toBeDefined();
    expect(basename(dir!)).toMatch(new RegExp(`^${TEST_NODAL_HOME_PREFIX}`));
    expect(resolve(dirname(dir!))).toBe(resolve(tmpdir()));
    expect(resolve(dir!)).not.toBe(resolve(homedir(), '.nodalai'));
    expect(existsSync(dir!)).toBe(true);
  });

  it('the shared base of every vitest config puts the guard in place, first of the setup files', async () => {
    const base = (await import(pathToFileURL(join(ROOT, 'vitest.base.ts')).href)) as {
      baseConfig: { test?: { setupFiles?: string | string[] } };
      NODAL_HOME_SETUP: string;
    };
    const setup = base.baseConfig.test?.setupFiles;
    expect([setup].flat()[0]).toBe(base.NODAL_HOME_SETUP);
    expect(base.NODAL_HOME_SETUP).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'setup-nodal-home.ts'),
    );
  });

  it('replaces a NODALAI_HOME the shell had set (a second instance of a developer), and remove() takes the folder away', () => {
    const env: NodeJS.ProcessEnv = { NODALAI_HOME: join(homedir(), 'my-second-nodal') };
    const home = isolateNodalHome(env);
    expect(env['NODALAI_HOME']).toBe(home.dir);
    expect(resolve(dirname(home.dir))).toBe(resolve(tmpdir()));
    writeFileSync(join(home.dir, 'config.json'), '{}');
    home.remove();
    expect(existsSync(home.dir)).toBe(false);
  });
});
