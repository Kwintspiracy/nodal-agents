// profile-guard.test.ts — no test process reaches the profile of the person
// running it (profile-guard.ts). The base of every package's config puts the
// guard in place (vitest-base.test.ts proves every package merges that base
// first); this file proves the guard is there and what it does.

import { describe, expect, it } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TEST_PROFILE_PREFIX, isolateProfile } from '../profile-guard';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');

describe('every test file runs in a profile of its own, never the person’s', () => {
  it('in this test process, the profile is a new folder in the temporary directory, and the Nodal folder is in it', () => {
    const profile = homedir();
    expect(basename(profile)).toMatch(new RegExp(`^${TEST_PROFILE_PREFIX}`));
    expect(resolve(dirname(profile))).toBe(resolve(tmpdir()));
    expect(process.env['USERPROFILE']).toBe(profile);
    expect(process.env['HOME']).toBe(profile);
    if (process.platform === 'win32') {
      expect(process.env['APPDATA']).toBe(join(profile, 'AppData', 'Roaming'));
    }
    expect(process.env['NODALAI_HOME']).toBe(join(profile, '.nodalai'));
    expect(existsSync(join(profile, '.nodalai'))).toBe(true);
  });

  it('the shared base of every vitest config puts the guard in place, first of the setup files', async () => {
    const base = (await import(pathToFileURL(join(ROOT, 'vitest.base.ts')).href)) as {
      baseConfig: { test?: { setupFiles?: string | string[] } };
      TEST_PROFILE_SETUP: string;
    };
    const setup = base.baseConfig.test?.setupFiles;
    expect([setup].flat()[0]).toBe(base.TEST_PROFILE_SETUP);
    expect(base.TEST_PROFILE_SETUP).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'setup-test-profile.ts'),
    );
  });

  it('replaces what the shell had set (a second instance of a developer), on every system, and remove() takes the profile away', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const shell = join(tmpdir(), 'the-person');
      const env: NodeJS.ProcessEnv = {
        USERPROFILE: shell,
        HOME: shell,
        APPDATA: join(shell, 'AppData', 'Roaming'),
        NODALAI_HOME: join(shell, 'my-second-nodal'),
      };
      const profile = isolateProfile(env, platform);
      expect(resolve(dirname(profile.dir))).toBe(resolve(tmpdir()));
      expect(env['USERPROFILE']).toBe(profile.dir);
      expect(env['HOME']).toBe(profile.dir);
      expect(env['NODALAI_HOME']).toBe(join(profile.dir, '.nodalai'));
      expect(env['APPDATA']).toBe(
        platform === 'win32'
          ? join(profile.dir, 'AppData', 'Roaming')
          : join(shell, 'AppData', 'Roaming'),
      );
      writeFileSync(join(profile.nodalHome, 'config.json'), '{}');
      profile.remove();
      expect(existsSync(profile.dir)).toBe(false);
    }
  });

  it('a profile that cannot be removed fails the file, naming the profile: a test stops what it starts', () => {
    const held = new Error('EBUSY: resource busy or locked');
    const profile = isolateProfile({}, process.platform, () => {
      throw held;
    });
    try {
      let thrown: unknown;
      try {
        profile.remove();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('TEST_PROFILE_NOT_REMOVED');
      expect((thrown as Error).message).toContain(profile.dir);
      expect((thrown as Error).message).toContain('EBUSY');
      expect((thrown as Error).cause).toBe(held);
    } finally {
      rmSync(profile.dir, { recursive: true, force: true });
    }
  });
});
