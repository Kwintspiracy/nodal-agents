// nodal-instances.test.ts — le registre des instances : un fichier par dossier,
// relu tel quel, retiré par son instance, et jamais ignoré en silence.

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { _forgetPrivateFoldersForTests, _setSystemToolTimeoutForTests } from '../private-folder';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NodalInstancesError,
  nodalInstancesDir,
  nodalHomeNotPrivate,
  openNodalHome,
  readNodalInstances,
  registerNodalInstance,
  unregisterNodalInstance,
} from '../nodal-instances';

let user: string;
beforeEach(() => {
  user = mkdtempSync(join(tmpdir(), 'nodal-instances-'));
});
afterEach(() => rmSync(user, { recursive: true, force: true }));

const NOW = new Date('2026-10-18T00:00:00.000Z');

describe('the instance registry', () => {
  it('records the home and the resolved entries, one file per instance', () => {
    const b = join(user, 'nodal-b');
    const cfg = join(user, 'cfg', 'config.json');
    registerNodalInstance({}, user, process.platform, NOW);
    registerNodalInstance(
      { NODALAI_HOME: b, NODALAI_CONFIG_PATH: cfg },
      user,
      process.platform,
      NOW,
    );
    // Registering again replaces the entry, it does not add one.
    registerNodalInstance(
      { NODALAI_HOME: b, NODALAI_CONFIG_PATH: cfg },
      user,
      process.platform,
      NOW,
    );

    expect(readdirSync(nodalInstancesDir(user))).toHaveLength(2);
    const byHome = new Map(readNodalInstances(user).map((r) => [r.home, r]));
    expect(byHome.get(join(user, '.nodalai'))?.entries.workspaces).toBe(
      join(user, '.nodalai', 'workspaces'),
    );
    expect(byHome.get(b)).toEqual({
      home: b,
      entries: {
        'config.json': cfg,
        workspaces: join(b, 'workspaces'),
        checkpoints: join(b, 'checkpoints'),
        sandbox: join(b, 'sandbox'),
        'tool-cache': join(b, 'tool-cache'),
      },
      registeredAt: NOW.toISOString(),
    });
  });

  it('is empty when nothing ever registered, and lives outside every Nodal home', () => {
    expect(readNodalInstances(user)).toEqual([]);
    expect(nodalInstancesDir(user)).toBe(join(user, '.nodalai-instances'));
  });

  it('removes only the entry of the instance that unregisters', () => {
    const b = join(user, 'nodal-b');
    registerNodalInstance({}, user);
    registerNodalInstance({ NODALAI_HOME: b }, user);
    unregisterNodalInstance({ NODALAI_HOME: b }, user);
    expect(readNodalInstances(user).map((r) => r.home)).toEqual([join(user, '.nodalai')]);
    unregisterNodalInstance({ NODALAI_HOME: b }, user);
  });

  it('refuses a malformed entry, naming the file, instead of skipping it', () => {
    registerNodalInstance({}, user);
    const bad = join(nodalInstancesDir(user), 'bad.json');
    writeFileSync(bad, JSON.stringify({ home: 'relative', entries: {}, registeredAt: 'x' }));
    expect(() => readNodalInstances(user)).toThrow(NodalInstancesError);
    expect(() => readNodalInstances(user)).toThrow(bad);
  });

  it('refuses to register an instance whose home is not absolute, and writes nothing', () => {
    expect(() => registerNodalInstance({ NODALAI_HOME: 'rel' }, user)).toThrow(
      /NODALAI_HOME must be an absolute path/,
    );
    expect(existsSync(nodalInstancesDir(user))).toBe(false);
  });

  it('says why it cannot register, instead of carrying on unregistered', () => {
    writeFileSync(join(user, '.nodalai-instances'), 'a file in the way');
    expect(() => registerNodalInstance({}, user)).toThrow(/Cannot register this instance/);
  });

  it('openNodalHome declares the instance BEFORE creating its home', () => {
    const b = join(user, 'nodal-b');
    expect(openNodalHome({ NODALAI_HOME: b }, user)).toBe(b);
    expect(existsSync(b)).toBe(true);
    expect(readNodalInstances(user).map((r) => r.home)).toEqual([b]);

    // A home that cannot be created is still declared: a stale entry costs
    // nothing, undeclared data would be readable by the others.
    writeFileSync(join(user, 'occupied'), 'x');
    const c = join(user, 'occupied', 'home');
    expect(() => openNodalHome({ NODALAI_HOME: c }, user)).toThrow(/cannot be created/);
    expect(readNodalInstances(user).map((r) => r.home)).toContain(c);
  });
});

describe('openNodalHome makes the folder private', () => {
  it('makes the folder private to this account, at its creation and at each opening @cap:installer-et-demarrer/moteur', () => {
    // Under a folder others can open, so that the new folder must be made
    // private (a temporary folder may already be: CI Windows hands down only
    // SYSTEM, Administrators and the account).
    if (process.platform === 'win32') {
      execFileSync(windowsTool('icacls.exe'), [user, '/grant', '*S-1-5-32-545:(OI)(CI)R'], {
        stdio: 'ignore',
      });
    }
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    expect(nodalHomeNotPrivate(dir)).toBeNull();
    if (process.platform === 'win32') {
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    // An install from before: its folder opened by others is made private
    // when Nodal opens it again.
    if (process.platform === 'win32') {
      execFileSync(windowsTool('icacls.exe'), [dir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], {
        stdio: 'ignore',
      });
    } else {
      chmodSync(dir, 0o755);
    }
    _forgetPrivateFoldersForTests();
    openNodalHome({ NODALAI_HOME: dir }, user);
    if (process.platform === 'win32') {
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'a folder that cannot be made private does not stop the opening: the reason is kept, with its code, for whoever must say it',
    () => {
      const dir = join(user, 'slow home');
      _forgetPrivateFoldersForTests();
      _setSystemToolTimeoutForTests(1);
      try {
        expect(openNodalHome({ NODALAI_HOME: dir }, user)).toBe(dir);
      } finally {
        _setSystemToolTimeoutForTests(null);
      }
      const why = nodalHomeNotPrivate(dir);
      expect(why?.code).toBe('PRIVATE_FOLDER_TOOL_TIMEOUT');
      expect(why?.message).toContain(dir);
      // Opened again once the tool answers: made private, and the reason gone.
      openNodalHome({ NODALAI_HOME: dir }, user);
      expect(nodalHomeNotPrivate(dir)).toBeNull();
    },
  );
});

function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

/**
 * What Nodal writes on a folder it makes private: protected, three entries
 * handed down, SYSTEM, Administrators and the account (a SID, or `LA` for the
 * built-in Administrator), in the order Windows keeps them.
 */
const PRIVATE_FOLDER_SDDL =
  /D:PAI(?=.*\(A;OICI;FA;;;SY\))(?=.*\(A;OICI;FA;;;BA\))(?:\(A;OICI;FA;;;(?:SY|BA|S-1-5-21-[0-9-]+|LA)\)){3}$/;

/** Owner and access list of a folder, as Windows keeps them. */
function folderSddl(dir: string): string {
  return execFileSync(
    join(windowsTool('WindowsPowerShell'), 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:SDDL_OF).Sddl'],
    { encoding: 'utf-8', env: { ...process.env, SDDL_OF: dir } },
  ).trim();
}
