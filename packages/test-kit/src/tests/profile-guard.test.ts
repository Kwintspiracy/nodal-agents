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
import { SHARED_TMPDIR_ENV } from '../shared-tmpdir';
import { CLUSTER_LOCK_DIR } from '../cluster-lock';
import { CLUSTER_REGISTRY_DIR } from '../cluster-registry';
import { TEST_PORT_RESERVATIONS } from '../test-ports';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');

describe('every test file runs in a profile of its own, never the person’s', () => {
  it('in this test process, the profile is a new folder in the run’s temporary directory, with the Nodal folder and the file’s own temporary directory in it', () => {
    const profile = homedir();
    const run = process.env[SHARED_TMPDIR_ENV];
    expect(run, 'the base passes the run’s temporary directory').toBeTruthy();
    expect(basename(profile)).toMatch(new RegExp(`^${TEST_PROFILE_PREFIX}`));
    expect(resolve(dirname(profile))).toBe(resolve(run!));
    expect(tmpdir()).toBe(join(profile, 'tmp'));
    for (const v of ['TEMP', 'TMP', 'TMPDIR']) expect(process.env[v]).toBe(join(profile, 'tmp'));
    expect(process.env['USERPROFILE']).toBe(profile);
    expect(process.env['HOME']).toBe(profile);
    if (process.platform === 'win32') {
      expect(process.env['APPDATA']).toBe(join(profile, 'AppData', 'Roaming'));
    }
    expect(process.env['NODALAI_HOME']).toBe(join(profile, '.nodalai'));
    expect(existsSync(join(profile, '.nodalai'))).toBe(true);
  });

  it('the shared base of every vitest config puts the guard in place, first of the setup files, then the stop of the sandbox work', async () => {
    const base = (await import(pathToFileURL(join(ROOT, 'vitest.base.ts')).href)) as {
      baseConfig: { test?: { setupFiles?: string | string[] } };
      TEST_PROFILE_SETUP: string;
      SANDBOX_STOP_SETUP: string;
    };
    const setup = [base.baseConfig.test?.setupFiles].flat();
    expect(setup.slice(0, 2)).toEqual([base.TEST_PROFILE_SETUP, base.SANDBOX_STOP_SETUP]);
    expect(base.TEST_PROFILE_SETUP).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'setup-test-profile.ts'),
    );
    // Registered after the profile's removal, it runs before it (afterAll
    // hooks run in reverse order): no broker nor job host holds the profile any more.
    expect(base.SANDBOX_STOP_SETUP).toBe(
      join(ROOT, 'packages', 'sandbox', 'src', 'setup-stop-sandbox-work.ts'),
    );
  });

  it('replaces what the shell had set (a second instance of a developer), on every system, and remove() takes the profile away', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const shell = join(tmpdir(), 'the-person');
      const run = tmpdir();
      const env: NodeJS.ProcessEnv = {
        USERPROFILE: shell,
        HOME: shell,
        APPDATA: join(shell, 'AppData', 'Roaming'),
        NODALAI_HOME: join(shell, 'my-second-nodal'),
        TEMP: shell,
        TMP: shell,
        TMPDIR: shell,
        [SHARED_TMPDIR_ENV]: run,
      };
      const profile = isolateProfile(env, platform);
      expect(resolve(dirname(profile.dir))).toBe(resolve(run));
      for (const v of ['TEMP', 'TMP', 'TMPDIR']) expect(env[v]).toBe(join(profile.dir, 'tmp'));
      expect(existsSync(join(profile.dir, 'tmp'))).toBe(true);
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
      // What still runs after the file writes to the run's folder, not a removed one.
      for (const v of ['TEMP', 'TMP', 'TMPDIR']) expect(env[v]).toBe(run);
    }
  });

  it('what every file of a run shares (the Postgres lock and registry, the port reservations) is in the run’s temporary directory, not in a file’s profile', () => {
    const run = process.env[SHARED_TMPDIR_ENV]!;
    expect(dirname(CLUSTER_LOCK_DIR)).toBe(run);
    expect(dirname(CLUSTER_REGISTRY_DIR)).toBe(run);
    expect(dirname(TEST_PORT_RESERVATIONS)).toBe(run);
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

  it('the roots a test run writes to (workspaces, tool caches, sandbox scripts) are folders of the file’s profile, removed with it', () => {
    const profile = homedir();
    for (const [name, folder] of [
      ['NODALAI_WORKSPACES_ROOT', 'test-workspaces'],
      ['NODALAI_TOOL_CACHE_ROOT', 'test-tool-cache'],
      ['NODALAI_SANDBOX_DIR', 'test-sandbox'],
    ] as const) {
      expect(process.env[name]).toBe(join(profile, folder));
      expect(existsSync(join(profile, folder))).toBe(true);
    }
  });
});
