// profile-guard.test.ts — no test process reaches the profile of the person
// running it (profile-guard.ts). The base of every package's config puts the
// guard in place (vitest-base.test.ts proves every package merges that base
// first); this file proves the guard is there and what it does.

import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TEST_PROFILE_NAME,
  TEST_PROFILE_TMP,
  isTestProfile,
  isolateProfile,
} from '../profile-guard';
import { SHARED_TMPDIR_ENV } from '../shared-tmpdir';
import { TEST_RUN_DIR_ENV, TEST_RUN_PREFIX } from '../test-run-dir';
import { CLUSTER_LOCK_DIR } from '../cluster-lock';
import { CLUSTER_REGISTRY_DIR } from '../cluster-registry';
import { TEST_PORT_RESERVATIONS } from '../test-ports';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');
const LIFETIME_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'profile-lifetime',
);
const VITEST_BIN = join(
  dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);

/**
 * A vitest run of fixtures/profile-lifetime, sharing a temporary directory of
 * its own: `left` is everything in it once the run is over.
 */
function runLifetimeFixture(files?: string): {
  status: number | null;
  output: string;
  left: string[];
} {
  const run = mkdtempSync(join(tmpdir(), 'nodal-profile-lifetime-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, [SHARED_TMPDIR_ENV]: run, NO_COLOR: '1' };
    // The nested run writes no report into the outer run's (CI) directory.
    delete env['NODAL_VITEST_REPORT_DIR'];
    if (files !== undefined) env['PROFILE_LIFETIME_FILES'] = files;
    else delete env['PROFILE_LIFETIME_FILES'];
    const r = spawnSync(
      process.execPath,
      [
        VITEST_BIN,
        'run',
        '--root',
        LIFETIME_FIXTURE,
        '--config',
        join(LIFETIME_FIXTURE, 'vitest.config.ts'),
      ],
      { cwd: LIFETIME_FIXTURE, env, encoding: 'utf8', windowsHide: true, timeout: 50_000 },
    );
    return {
      status: r.status,
      output: `${r.stdout}${r.stderr}`,
      left: readdirSync(run),
    };
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
}

const PROJECTS_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'projects-run-dir',
);

describe('every test file runs in a profile of its own, never the person’s', () => {
  it('a test profile is a profile name in a run folder, and nothing else is', () => {
    const run = join('x', `${TEST_RUN_PREFIX}AbC123`);
    expect(isTestProfile(join(run, 'pAb12Cd'))).toBe(true);
    // The person's home, a profile name outside a run, a run's other entries.
    expect(isTestProfile(join('x', 'home', 'me'))).toBe(false);
    expect(isTestProfile(join('x', 'pAb12Cd'))).toBe(false);
    expect(isTestProfile(join(run, 'pAb12C'))).toBe(false);
    expect(isTestProfile(join(run, 'tAb12Cd'))).toBe(false);
    expect(isTestProfile(join(run, 'pAb12Cd', 't'))).toBe(false);
  });

  it('in this test process, the profile is a new folder in the run’s folder, in the run’s temporary directory, with the Nodal folder and the file’s own temporary directory in it', () => {
    const profile = homedir();
    const shared = process.env[SHARED_TMPDIR_ENV];
    const run = process.env[TEST_RUN_DIR_ENV];
    expect(shared, 'the base passes the run’s temporary directory').toBeTruthy();
    expect(run, 'the base’s globalSetup passes the run’s folder').toBeTruthy();
    expect(basename(profile)).toMatch(TEST_PROFILE_NAME);
    expect(isTestProfile(profile)).toBe(true);
    // Short names: the profile and its temporary folder add ten characters to
    // the run folder's path (`/pXXXXXX/t`), the run folder alone naming what it is.
    expect(tmpdir().length - run!.length).toBe(10);
    expect(resolve(dirname(profile))).toBe(resolve(run!));
    expect(basename(run!)).toMatch(new RegExp(`^${TEST_RUN_PREFIX}`));
    expect(resolve(dirname(run!))).toBe(resolve(shared!));
    expect(tmpdir()).toBe(join(profile, TEST_PROFILE_TMP));
    for (const v of ['TEMP', 'TMP', 'TMPDIR'])
      expect(process.env[v]).toBe(join(profile, TEST_PROFILE_TMP));
    expect(process.env['USERPROFILE']).toBe(profile);
    expect(process.env['HOME']).toBe(profile);
    if (process.platform === 'win32') {
      expect(process.env['APPDATA']).toBe(join(profile, 'AppData', 'Roaming'));
    }
    expect(process.env['NODALAI_HOME']).toBe(join(profile, '.nodalai'));
    expect(existsSync(join(profile, '.nodalai'))).toBe(true);
  });

  it('the shared base of every vitest config puts the guard in place, first of the setup files, then the stop of the sandbox work, and its runner', async () => {
    const base = (await import(pathToFileURL(join(ROOT, 'vitest.base.ts')).href)) as {
      baseConfig: {
        test?: { setupFiles?: string | string[]; globalSetup?: string | string[]; runner?: string };
      };
      PROFILE_RUNNER: string;
      TEST_RUN_SETUP: string;
      TEST_PROFILE_SETUP: string;
      SANDBOX_STOP_SETUP: string;
    };
    const setup = [base.baseConfig.test?.setupFiles].flat();
    expect(setup.slice(0, 2)).toEqual([base.TEST_PROFILE_SETUP, base.SANDBOX_STOP_SETUP]);
    // The run's folder, made before any worker and removed when the run ends.
    expect([base.baseConfig.test?.globalSetup].flat()).toEqual([base.TEST_RUN_SETUP]);
    expect(base.TEST_RUN_SETUP).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'setup-test-run.ts'),
    );
    // The runner removes the profiles, whatever happened to the file's cases.
    expect(base.baseConfig.test?.runner).toBe(base.PROFILE_RUNNER);
    expect(base.PROFILE_RUNNER).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'profile-runner.ts'),
    );
    expect(base.TEST_PROFILE_SETUP).toBe(
      join(ROOT, 'packages', 'test-kit', 'src', 'setup-test-profile.ts'),
    );
    // An afterAll of the file: it runs before the runner removes the profile,
    // so no broker nor job host holds the profile any more.
    expect(base.SANDBOX_STOP_SETUP).toBe(
      join(ROOT, 'packages', 'sandbox', 'src', 'setup-stop-sandbox-work.ts'),
    );
  });

  it('replaces what the shell had set (a second instance of a developer), on every system, and remove() takes the profile away', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const shell = join(tmpdir(), 'the-person');
      const run = tmpdir();
      const runFolder = mkdtempSync(join(run, 'run-folder-'));
      const env: NodeJS.ProcessEnv = {
        USERPROFILE: shell,
        HOME: shell,
        APPDATA: join(shell, 'AppData', 'Roaming'),
        NODALAI_HOME: join(shell, 'my-second-nodal'),
        TEMP: shell,
        TMP: shell,
        TMPDIR: shell,
        [SHARED_TMPDIR_ENV]: run,
        [TEST_RUN_DIR_ENV]: runFolder,
      };
      const profile = isolateProfile(env, platform);
      expect(resolve(dirname(profile.dir))).toBe(resolve(runFolder));
      for (const v of ['TEMP', 'TMP', 'TMPDIR'])
        expect(env[v]).toBe(join(profile.dir, TEST_PROFILE_TMP));
      expect(existsSync(join(profile.dir, TEST_PROFILE_TMP))).toBe(true);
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
      rmSync(runFolder, { recursive: true, force: true });
    }
  });

  it('a profile outside a run folder is refused, not made somewhere else', () => {
    expect(() => isolateProfile({ [SHARED_TMPDIR_ENV]: tmpdir() }, process.platform)).toThrow(
      /TEST_RUN_DIR_UNSET: NODAL_TEST_RUN_DIR is not set/,
    );
  });

  it('what every file of a run shares (the Postgres lock and registry, the port reservations) is in the run’s temporary directory, not in a file’s profile', () => {
    const run = process.env[SHARED_TMPDIR_ENV]!;
    expect(dirname(CLUSTER_LOCK_DIR)).toBe(run);
    expect(dirname(CLUSTER_REGISTRY_DIR)).toBe(run);
    expect(dirname(TEST_PORT_RESERVATIONS)).toBe(run);
  });

  it('a profile that cannot be removed fails the file, naming the profile: a test stops what it starts', () => {
    const held = new Error('EBUSY: resource busy or locked');
    const profile = isolateProfile({ [TEST_RUN_DIR_ENV]: tmpdir() }, process.platform, () => {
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

  // Mesure du 20/12 : un profil restait dans le dossier temporaire pour CHAQUE
  // fichier sauté du lot, et aucun ne disait pourquoi. vitest n'appelle aucun
  // crochet d'un fichier dont tous les cas sont sautés, ni d'un fichier dont
  // l'import lève : un `afterAll` ne les retire pas.
  it('no profile outlives its file, whether the file ran, had every case skipped, or failed at its import', () => {
    const { status, output, left } = runLifetimeFixture();
    // The broken file is red, as it should be; the two others ran their way.
    expect(status, output).toBe(1);
    expect(output).toContain('PROFILE_LIFETIME_BROKEN_IMPORT');
    expect(output).toMatch(/Test Files\s+1 failed \| 1 passed \| 1 skipped \(3\)/);
    expect(output).not.toContain('TEST_PROFILE_NOT_REMOVED');
    expect(left, output).toEqual([]);
  });

  // Une configuration à projets (runner, db) : chaque projet hérite du
  // globalSetup de la base et crée un dossier de run, le dernier posé gagne, et
  // un worker d'un projet peut travailler dans le dossier de l'autre. Aucun
  // dossier ne part avant que TOUS les projets aient fini.
  it('with several projects, no run folder is removed before every project is over, and none outlives the run', () => {
    const run = mkdtempSync(join(tmpdir(), 'nodal-projects-run-'));
    const marks = mkdtempSync(join(tmpdir(), 'nodal-projects-marks-'));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        [SHARED_TMPDIR_ENV]: run,
        PROJECTS_RUN_DIR_MARKS: marks,
        NO_COLOR: '1',
      };
      delete env['NODAL_VITEST_REPORT_DIR'];
      const r = spawnSync(
        process.execPath,
        [
          VITEST_BIN,
          'run',
          '--root',
          PROJECTS_FIXTURE,
          '--config',
          join(PROJECTS_FIXTURE, 'vitest.config.ts'),
        ],
        { cwd: PROJECTS_FIXTURE, env, encoding: 'utf8', windowsHide: true, timeout: 50_000 },
      );
      const output = `${r.stdout}${r.stderr}`;
      expect(output).toMatch(/Test Files\s+2 passed \(2\)/);
      expect(r.status, output).toBe(0);
      expect(readdirSync(marks).sort()).toEqual(['fast.json', 'slow.json']);
      expect(readdirSync(run), output).toEqual([]);
    } finally {
      rmSync(run, { recursive: true, force: true });
      rmSync(marks, { recursive: true, force: true });
    }
  });

  it('a profile whose removal fails fails its file, naming it, even when every case passed', () => {
    const { status, output } = runLifetimeFixture('unremovable.fixture.ts');
    expect(output).toMatch(/Test Files\s+1 failed \(1\)/);
    expect(output).toMatch(/Tests\s+1 passed \(1\)/);
    expect(output).toContain(
      'TEST_PROFILE_NOT_REMOVED: the test profile unremovable-profile could not be removed',
    );
    expect(status, output).toBe(1);
  });

  it('a profile whose removal fails fails the run, naming it, when its file ran no hook', () => {
    const { status, output } = runLifetimeFixture('unremovable-skipped.fixture.ts');
    expect(output).toContain(
      'TEST_PROFILE_NOT_REMOVED: the test profile unremovable-skipped-profile could not be removed',
    );
    expect(status, output).toBe(1);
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
