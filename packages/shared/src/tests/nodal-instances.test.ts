// nodal-instances.test.ts — le registre des instances : un fichier par dossier,
// relu tel quel, retiré par son instance, et jamais ignoré en silence.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  _forgetPrivateFoldersForTests,
  _setSystemToolTimeoutForTests,
  PRIVATE_FOLDER_ADVICE,
  PRIVATE_FOLDER_OWNER_ADVICE,
  PRIVATE_FILE_ENTRY_ADVICE,
  PrivateFolderError,
  makeFolderPrivate,
  planPrivacy,
  privateFileFault,
  privateFolderFault,
  type Reading,
} from '../private-folder';
import { PRIVATE_FOLDER_ENTRIES_ADVICE, secretStateFiles } from '../state-files';
import {
  interruptPermissionWrite,
  type PermissionWriteInterruption,
} from './fixtures/interrupted-permission-write';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  _forgetSaidReadersForTests,
  NodalHomeNotPrivateError,
  NodalInstancesError,
  describeFolderReader,
  describeHomeReader,
  nodalInstancesDir,
  openNodalHome,
  readNodalInstances,
  nodalHomeFolder,
  registerNodalInstance,
  unregisterNodalInstance,
} from '../nodal-instances';
import { NODAL_HOME_FOLDERS, NODAL_HOME_FOLDER_NAMES, type NodalHomeFolder } from '../nodal-home';

// The two boundaries a write of permissions crosses, as pass-through spies: a
// test that interrupts a write doubles them (fixtures/interrupted-permission-write.ts),
// every other call reaches the real function.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) };
});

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

  // Two processes of the SAME instance register it at the same moment (two
  // `up` started together, measured on #1251): on Windows, a rename onto a
  // file another rename is replacing fails with EPERM. The rule is general: a
  // registration whose own write fails is judged on the file read back
  // (`placeThenJudge`). Its write is made to fail for real here, sequentially
  // in this process: a directory sits where it stages its file
  // (`<file>.<pid>.tmp`), so writing it fails whatever the platform.
  //
  // What these tests prove: a real failure of the write, deterministic (it
  // happens on every run), and the judgement on the file read back after it.
  // What they do not prove: the collision between two processes itself. No
  // test makes two real processes rename at the same moment; without a seam
  // in the production code such a test would turn red only now and then if
  // the rule broke.
  const blockStaging = (file: string) => mkdirSync(`${file}.${process.pid}.tmp`);

  it('the entry already in place when this registration’s own write fails: kept, not an error', () => {
    const b = join(user, 'nodal-b');
    // The other registration of the same instance, already done.
    const file = registerNodalInstance({ NODALAI_HOME: b }, user, process.platform, NOW);
    blockStaging(file);
    expect(registerNodalInstance({ NODALAI_HOME: b }, user, process.platform, NOW)).toBe(file);
    expect(readNodalInstances(user)).toEqual([
      expect.objectContaining({
        home: b,
        entries: expect.objectContaining({ workspaces: join(b, 'workspaces') }),
      }),
    ]);
  });

  it('a failed write with nobody else writing the entry stays an error', () => {
    const b = join(user, 'nodal-b');
    const file = registerNodalInstance({ NODALAI_HOME: b }, user, process.platform, NOW);
    unregisterNodalInstance({ NODALAI_HOME: b }, user);
    blockStaging(file);
    expect(() => registerNodalInstance({ NODALAI_HOME: b }, user, process.platform, NOW)).toThrow(
      /Cannot register this instance/,
    );
    expect(readNodalInstances(user)).toEqual([]);
  });

  it('a failed write while the file holds OTHER entries for that folder stays an error', () => {
    const b = join(user, 'nodal-b');
    const file = registerNodalInstance(
      { NODALAI_HOME: b, NODALAI_CONFIG_PATH: join(user, 'elsewhere', 'config.json') },
      user,
      process.platform,
      NOW,
    );
    blockStaging(file);
    expect(() => registerNodalInstance({ NODALAI_HOME: b }, user, process.platform, NOW)).toThrow(
      /Cannot register this instance/,
    );
  });

  it('says why it cannot register, instead of carrying on unregistered', () => {
    writeFileSync(join(user, '.nodalai-instances'), 'a file in the way');
    expect(() => registerNodalInstance({}, user)).toThrow(/Cannot register this instance/);
  });

  it('openNodalHome declares the instance BEFORE creating its home', () => {
    const b = join(user, 'nodal-b');
    expect(openNodalHome({ NODALAI_HOME: b }, user).dir).toBe(b);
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

/**
 * Let Users in on the folder `folder` by an entry SET ON IT, handed down to
 * what it holds (Windows): read (`R`) or modify (`M`); or give it `mode`
 * (POSIX). Used on a folder ABOVE the one Nodal opens, which then inherits
 * the entry, and on the folder Nodal opens: a read entry set there is left
 * and said, a modify entry refused.
 */
function openFolder(folder: string, mode = 0o755, rights: 'R' | 'M' = 'R'): void {
  if (process.platform === 'win32') {
    execFileSync(windowsTool('icacls.exe'), [folder, '/grant', `*S-1-5-32-545:(OI)(CI)${rights}`], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    chmodSync(folder, mode);
  }
}

/**
 * What an older install may have: Users let in on `path` (Windows) or `mode`
 * (POSIX). A file gets an entry of its own. A folder gets it the way a folder
 * Nodal may change gets it: INHERITED, from the folder above (opened here; it
 * must be the test's own), with inheritance turned back on if the folder had
 * been made private. An entry set on the folder itself is never removed
 * (`openFolder` makes that case).
 */
function widen(path: string, mode: number): void {
  if (process.platform !== 'win32') {
    chmodSync(path, mode);
    return;
  }
  if (!statSync(path).isDirectory()) {
    execFileSync(windowsTool('icacls.exe'), [path, '/grant', '*S-1-5-32-545:R'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  const above = dirname(path);
  if (above !== user && !above.startsWith(user + '\\')) {
    throw new Error(`widen: ${above} is not inside this test's folder ${user}`);
  }
  openFolder(above);
  execFileSync(windowsTool('icacls.exe'), [path, '/inheritance:e'], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

describe('openNodalHome makes the folder private, or Nodal does not start @cap:installer-et-demarrer/moteur', () => {
  it('at its creation and at each opening, and says what it changed, with what there was', () => {
    // Under a folder others can open, so that the new folder must be made
    // private (a temporary folder may already be: CI Windows hands down only
    // SYSTEM, Administrators and the account).
    openFolder(user);
    const dir = join(user, 'home');
    const created = openNodalHome({ NODALAI_HOME: dir }, user);
    if (process.platform === 'win32') {
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
      // Created under a folder that lets Users in, it inherited them for an instant.
      expect(created.madePrivate.map((c) => [c.path, /;BU\)/.test(c.before)])).toEqual([
        [dir, true],
      ]);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      // Created 0700: nothing to change, nothing said.
      expect(created.madePrivate).toEqual([]);
    }
    // An install from before: its folder opened by others is made private
    // when Nodal opens it again, and the change is said with the old list.
    widen(dir, 0o755);
    _forgetPrivateFoldersForTests();
    const reopened = openNodalHome({ NODALAI_HOME: dir }, user);
    expect(reopened.madePrivate).toHaveLength(1);
    const [change] = reopened.madePrivate;
    expect(change?.path).toBe(dir);
    if (process.platform === 'win32') {
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
      expect(change?.before).toContain('(A;OICIID;FR;;;BU)');
      expect(change?.after).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(change).toEqual({ path: dir, before: 'mode 755', after: 'mode 700' });
    }
    // Private already: read, nothing written, nothing said.
    _forgetPrivateFoldersForTests();
    expect(openNodalHome({ NODALAI_HOME: dir }, user).madePrivate).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: under a parent folder whose list lets another account modify it: made private, the three entries and nothing else',
    () => {
      const parent = join(user, 'open parent');
      mkdirSync(parent);
      execFileSync(
        windowsTool('icacls.exe'),
        [parent, '/inheritance:d', '/grant', '*S-1-5-32-545:(OI)(CI)M'],
        { stdio: 'ignore', windowsHide: true },
      );
      const dir = join(parent, 'home');
      mkdirSync(dir);
      _forgetPrivateFoldersForTests();
      const opened = openNodalHome({ NODALAI_HOME: dir }, user);
      expect(opened.madePrivate.map((c) => c.path)).toEqual([dir]);
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    },
  );

  // One reading per folder and process (private-folder.ts, `knownPrivate`):
  // `up` opens its folder at its first step and again through each config
  // write, and each reading is a PowerShell call on Windows. A later opening
  // in the same process reads nothing; the next process reads again.
  it('opened once per process: a later opening reads nothing, the next process reads again', () => {
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    // Widened after the opening, in the same process: not read again, so not seen.
    widen(dir, 0o755);
    expect(openNodalHome({ NODALAI_HOME: dir }, user).madePrivate).toEqual([]);
    if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o755);
    // A new process (what this reset stands for) reads it, and makes it private.
    _forgetPrivateFoldersForTests();
    expect(openNodalHome({ NODALAI_HOME: dir }, user).madePrivate.map((c) => c.path)).toEqual([
      dir,
    ]);
  });

  it('opened once per process, not once per copy of the module: a second copy reads nothing', async () => {
    // A bundler loads these modules more than once in one process (the
    // dashboard's start hook and its server actions are built apart). What
    // one copy read is the process's.
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    widen(dir, 0o755);
    vi.resetModules();
    const other = await import('../nodal-instances');
    expect(other.openNodalHome).not.toBe(openNodalHome); // a second copy indeed
    // Not read again, so the widening is not seen, and nothing is changed.
    expect(other.openNodalHome({ NODALAI_HOME: dir }, user).madePrivate).toEqual([]);
    if (process.platform === 'win32') expect(folderSddl(dir)).not.toMatch(PRIVATE_FOLDER_SDDL);
    else expect(statSync(dir).mode & 0o777).toBe(0o755);
  });

  it('a folder removed and created again under the same path is read again, in the same process', () => {
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    widen(dir, 0o755);
    expect(openNodalHome({ NODALAI_HOME: dir }, user).madePrivate.map((c) => c.path)).toEqual([
      dir,
    ]);
    if (process.platform === 'win32') expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    else expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('a secret file already there with a wider list of its own is made private too', () => {
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    const key = join(dir, 'secrets.key');
    writeFileSync(key, 'k');
    widen(key, 0o644);
    if (process.platform === 'win32') {
      // Measured: Windows does not check the right to go through a folder
      // ("Bypass traverse checking"), so such a file opens by its full path
      // even when its folder refuses to be listed. Here the folder refuses this
      // very account, and the file still opens.
      const me = currentSid();
      execFileSync(windowsTool('icacls.exe'), [dir, '/deny', `*${me}:(RD)`], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        expect(() => readdirSync(dir)).toThrow(/EPERM/);
        expect(readFileSync(key, 'utf-8')).toBe('k');
      } finally {
        execFileSync(windowsTool('icacls.exe'), [dir, '/remove:d', `*${me}`], {
          stdio: 'ignore',
          windowsHide: true,
        });
      }
    }
    _forgetPrivateFoldersForTests();
    const opened = openNodalHome({ NODALAI_HOME: dir }, user);
    expect(opened.madePrivate.map((c) => c.path)).toEqual([key]);
    if (process.platform === 'win32') {
      expect(opened.madePrivate[0]?.before).toContain(';BU)');
      // Its own list: the three, nothing inherited.
      expect(folderSddl(key)).toMatch(/D:PAI(\(A;;FA;;;(SY|BA|S-1-5-21-[0-9-]+|LA)\)){3}$/);
    } else {
      expect(statSync(key).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(key, 'utf-8')).toBe('k');
  });

  it('the folder of a config kept elsewhere (NODALAI_CONFIG_PATH) is read, never changed: not private, Nodal does not start', () => {
    const dir = join(user, 'home');
    const elsewhere = join(user, 'shared config');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'config.json'), '{}');
    widen(elsewhere, 0o755);
    const before = process.platform === 'win32' ? folderSddl(elsewhere) : statSync(elsewhere).mode;
    const err = (() => {
      try {
        openNodalHome(
          { NODALAI_HOME: dir, NODALAI_CONFIG_PATH: join(elsewhere, 'config.json') },
          user,
        );
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
    expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    expect((err as Error).message).toContain(`The folder ${elsewhere} is not private`);
    expect((err as Error).message).toContain('Nodal did not start');
    expect((err as Error).message).toContain('NODALAI_HOME');
    expect(process.platform === 'win32' ? folderSddl(elsewhere) : statSync(elsewhere).mode).toBe(
      before,
    );
  });

  it.skipIf(process.platform !== 'win32')(
    'a permission tool that is not there stops the opening, named: never taken for a yes',
    () => {
      const dir = join(user, 'home');
      // The tools are found under %SystemRoot%\System32: here, a folder without them.
      const noTools = join(user, 'no-system-root');
      mkdirSync(noTools, { recursive: true });
      _forgetPrivateFoldersForTests();
      const before = process.env['SystemRoot'];
      process.env['SystemRoot'] = noTools;
      let err: unknown = null;
      try {
        openNodalHome({ NODALAI_HOME: dir }, user);
      } catch (e) {
        err = e;
      } finally {
        process.env['SystemRoot'] = before;
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      // Nodal could not check: said as such, the tool's answer quoted, never
      // "not private" nor "move the folder".
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
      expect((err as Error).message).toContain(`Could not check that the folder ${dir} is private`);
      expect((err as Error).message).toContain(
        'powershell.exe failed while reading the permissions',
      );
      expect((err as Error).message).toContain('ENOENT');
      expect((err as Error).message).toContain(
        'Nodal did not start: it does not run from a folder it could not check.',
      );
      expect((err as Error).message).toContain('What the tool answered is quoted above.');
      expect((err as Error).message).not.toContain('is not private');
      expect((err as Error).message).not.toContain(PRIVATE_FOLDER_ADVICE);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'a folder whose permissions cannot be read in time stops the opening, with its code and what to do',
    () => {
      const dir = join(user, 'slow home');
      _forgetPrivateFoldersForTests();
      _setSystemToolTimeoutForTests(1);
      let err: unknown = null;
      try {
        openNodalHome({ NODALAI_HOME: dir }, user);
      } catch (e) {
        err = e;
      } finally {
        _setSystemToolTimeoutForTests(null);
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_TOOL_TIMEOUT');
      expect((err as Error).message).toContain(dir);
      expect((err as Error).message).toContain(`Could not check that the folder ${dir} is private`);
      expect((err as Error).message).toContain('did not answer within 1 ms');
      expect((err as Error).message).toContain(
        'Nodal did not start: it does not run from a folder it could not check.',
      );
      expect((err as Error).message).toContain('Try again once the machine is less busy.');
      expect((err as Error).message).toContain('check that the tool named above starts');
      expect((err as Error).message).not.toContain('is not private');
      // Opened again once the tool answers: private, whether the folder had to
      // be changed or already was (a CI's temporary folder may hand down only
      // the account, SYSTEM and Administrators).
      openNodalHome({ NODALAI_HOME: dir }, user);
      expect(privateFolderFault(folderSddl(dir), currentSid())).toBeNull();
    },
  );

  // Nodal started from PowerShell 7 inherits its PSModulePath, which names
  // PowerShell 7's own modules first. Windows PowerShell 5.1, which reads the
  // permissions, then finds Get-Acl in a module it cannot load (measured on CI
  // Windows: a step run from pwsh). Here the first directory of PSModulePath
  // holds a Microsoft.PowerShell.Security that 5.1 cannot load, as PowerShell
  // 7's is.
  it.skipIf(process.platform !== 'win32')(
    'Windows: the permissions are read the same whatever PSModulePath started Nodal (a module PowerShell 5.1 cannot load first in it)',
    () => {
      const modules = join(user, 'modules of another powershell');
      const security = join(modules, 'Microsoft.PowerShell.Security');
      mkdirSync(security, { recursive: true });
      writeFileSync(
        join(security, 'Microsoft.PowerShell.Security.psd1'),
        "@{ ModuleVersion = '7.4.0.0'; PowerShellVersion = '7.4'; CompatiblePSEditions = @('Core'); " +
          "CmdletsToExport = @('Get-Acl', 'Set-Acl'); RootModule = 'missing.dll' }\n",
      );
      const dir = join(user, 'home from pwsh');
      openFolder(user);
      _forgetPrivateFoldersForTests();
      const before = process.env['PSModulePath'];
      process.env['PSModulePath'] = [modules, before ?? ''].join(';');
      try {
        openNodalHome({ NODALAI_HOME: dir }, user);
      } finally {
        if (before === undefined) delete process.env['PSModulePath'];
        else process.env['PSModulePath'] = before;
      }
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    },
  );
});

// Nodal makes its folder private by setting its three entries on it and by no
// longer inheriting (private-folder.ts, `folderNeed`). What someone set on the
// folder itself is never undone: an entry there that lets another account in
// refuses the opening, nothing written; deny entries, CREATOR OWNER, OWNER
// RIGHTS and the account's other entries stay. The same rule for every folder
// Nodal checks, the folder of a config kept elsewhere included.
describe('what Nodal never undoes in a folder it makes private @cap:installer-et-demarrer/moteur', () => {
  function openingError(env: Record<string, string>): NodalHomeNotPrivateError {
    _forgetPrivateFoldersForTests();
    try {
      openNodalHome(env, user);
    } catch (e) {
      expect(e).toBeInstanceOf(NodalHomeNotPrivateError);
      return e as NodalHomeNotPrivateError;
    }
    throw new Error('the opening was not refused');
  }

  /** What was said on the console during `run`, one line per call. */
  function saidDuring(run: () => void): string[] {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      run();
      return warn.mock.calls.map((c) => String(c[0]));
    } finally {
      warn.mockRestore();
    }
  }

  it.skipIf(process.platform !== 'win32')(
    'Windows: an entry set on the Nodal folder itself lets Users READ: Nodal starts, the entry left exactly as it was, returned and said once per process',
    () => {
      // Under a private folder, so that the only entry for anyone else is the
      // one set here (a temporary folder may hand down more).
      makeFolderPrivate(user);
      const dir = join(user, 'shared home');
      mkdirSync(dir);
      writeFileSync(join(dir, 'kept.txt'), 'x');
      openFolder(dir);
      const before = folderSddl(dir);
      _forgetPrivateFoldersForTests();
      _forgetSaidReadersForTests();
      let opened: ReturnType<typeof openNodalHome> | undefined;
      const said = saidDuring(() => {
        opened = openNodalHome({ NODALAI_HOME: dir }, user);
      });
      expect(opened!.madePrivate).toEqual([]);
      expect(opened!.readableBy).toEqual([{ folder: dir, who: 'BU', entry: '(A;OICI;FR;;;BU)' }]);
      expect(said).toEqual([describeHomeReader(opened!.readableBy[0]!, true)]);
      expect(said[0]).toContain(
        `The folder ${dir} can be read by BU: an entry set on the folder itself lets them read it ((A;OICI;FR;;;BU)).`,
      );
      expect(folderSddl(dir)).toBe(before);
      expect(readdirSync(dir)).toEqual(['kept.txt']);
      // Read again (a reading the process forgot): returned, not said again.
      _forgetPrivateFoldersForTests();
      const again = saidDuring(() => {
        expect(openNodalHome({ NODALAI_HOME: dir }, user).readableBy.map((r) => r.who)).toEqual([
          'BU',
        ]);
      });
      expect(again).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: an entry set on the Nodal folder itself lets Users MODIFY: refused, named with what was read, its list left exactly as it was',
    () => {
      const dir = join(user, 'shared home');
      mkdirSync(dir);
      writeFileSync(join(dir, 'kept.txt'), 'x');
      openFolder(dir, 0o755, 'M');
      const before = folderSddl(dir);
      const err = openingError({ NODALAI_HOME: dir });
      expect(err.code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect(err.message).toContain(
        `The folder ${dir} is not private to the account running Nodal: entries set on the folder itself let other accounts do more than read it (BU: D:`,
      );
      expect(err.message).toContain('; nothing was changed');
      expect(err.message).toContain(
        'Nodal did not start: it does not run from a folder other accounts can change.',
      );
      expect(err.message).toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
      // A disk is not the cause: the disk advice is not said.
      expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
      expect(folderSddl(dir)).toBe(before);
      expect(readdirSync(dir)).toEqual(['kept.txt']);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: the folder of a config kept elsewhere: a read entry set on it is left and said (secret files only), a modify entry refused, never changed',
    () => {
      makeFolderPrivate(user);
      const dir = join(user, 'home');
      const elsewhere = join(user, 'shared config');
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, 'config.json'), '{}');
      openFolder(elsewhere);
      const env = { NODALAI_HOME: dir, NODALAI_CONFIG_PATH: join(elsewhere, 'config.json') };
      const before = folderSddl(elsewhere);
      _forgetPrivateFoldersForTests();
      _forgetSaidReadersForTests();
      let opened: ReturnType<typeof openNodalHome> | undefined;
      const said = saidDuring(() => {
        opened = openNodalHome(env, user);
      });
      expect(opened!.readableBy).toEqual([
        { folder: elsewhere, who: 'BU', entry: '(A;OICI;FR;;;BU)' },
      ]);
      expect(said.filter((t) => t.includes('can be read by'))).toEqual([
        describeHomeReader(opened!.readableBy[0]!, false),
      ]);
      // Not the Nodal folder: what it holds is not named as closed.
      expect(said.join('\n')).not.toContain('its database');
      expect(folderSddl(elsewhere)).toBe(before);

      const changed = join(user, 'changed config');
      mkdirSync(changed);
      writeFileSync(join(changed, 'config.json'), '{}');
      openFolder(changed, 0o755, 'M');
      const changedBefore = folderSddl(changed);
      const err = openingError({
        NODALAI_HOME: dir,
        NODALAI_CONFIG_PATH: join(changed, 'config.json'),
      });
      expect(err.code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect(err.message).toContain(`The folder ${changed} is not private`);
      expect(err.message).toContain(
        'entries set on the folder itself let other accounts do more than read it (BU',
      );
      expect(err.message).toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
      expect(folderSddl(changed)).toBe(changedBefore);
    },
  );

  // The notice, said by the opening: once per process and per account named,
  // whichever folder carries the entry. Here the tools are doubled (nothing is
  // set on this machine): the Nodal folder and the folder of a config kept
  // elsewhere both carry a read entry for the same group.
  it.skipIf(process.platform !== 'win32')(
    'Windows: a Nodal folder refused, opened as the CLI opens it (its folders to create): nothing created in it, nothing written (tools doubled)',
    () => {
      const dir = join(user, 'home');
      mkdirSync(dir);
      writeFileSync(join(dir, 'config.json'), '{}');
      const ME = 'S-1-5-21-1-2-3-1001';
      // An entry set on the folder lets Users modify it.
      const CHANGEABLE = `O:${ME}D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1301bf;;;BU)`;
      const exec = vi.mocked(execFileSync);
      const passThrough = exec.getMockImplementation()!;
      const written: string[][] = [];
      exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
        if (/(^|[\\/])icacls\.exe$/i.test(file)) {
          written.push([...args]);
          return '';
        }
        const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        const paths = env?.['NODAL_PRIVATE_PATHS'];
        if (paths === undefined) return passThrough(file, args, options as never);
        const lines = paths
          .split('\n')
          .map((p) => (existsSync(p) && statSync(p).isDirectory() ? CHANGEABLE : '-'));
        return [`"host\\me","${ME}"`, ...lines].join('\r\n');
      }) as typeof execFileSync);
      const before = readdirSync(dir).sort();
      let err: unknown = null;
      try {
        _forgetPrivateFoldersForTests();
        openNodalHome({ NODALAI_HOME: dir }, user, undefined, { create: NODAL_HOME_FOLDER_NAMES });
      } catch (e) {
        err = e;
      } finally {
        exec.mockImplementation(passThrough);
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect(readdirSync(dir).sort()).toEqual(before);
      expect(written).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: the same account reading the Nodal folder and the folder of its config: said once, naming the Nodal folder (tools doubled)',
    () => {
      const dir = join(user, 'home');
      const elsewhere = join(user, 'cfg');
      mkdirSync(dir);
      mkdirSync(elsewhere);
      const ME = 'S-1-5-21-1-2-3-1001';
      const GROUP = 'S-1-5-21-1-2-3-1010';
      const READ = `O:${ME}D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;
      const exec = vi.mocked(execFileSync);
      const passThrough = exec.getMockImplementation()!;
      const written: string[][] = [];
      exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
        if (/(^|[\\/])icacls\.exe$/i.test(file)) {
          written.push([...args]);
          return '';
        }
        const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        const paths = env?.['NODAL_PRIVATE_PATHS'];
        if (paths === undefined) return passThrough(file, args, options as never);
        // One reading for every folder: each folder there reads as READ, a
        // file as absent.
        const lines = paths
          .split('\n')
          .map((p) => (existsSync(p) && statSync(p).isDirectory() ? READ : '-'));
        return [`"host\\me","${ME}"`, ...lines].join('\r\n');
      }) as typeof execFileSync);
      let opened: ReturnType<typeof openNodalHome> | undefined;
      let said: string[];
      try {
        _forgetPrivateFoldersForTests();
        _forgetSaidReadersForTests();
        said = saidDuring(() => {
          opened = openNodalHome(
            { NODALAI_HOME: dir, NODALAI_CONFIG_PATH: join(elsewhere, 'config.json') },
            user,
          );
        });
      } finally {
        exec.mockImplementation(passThrough);
      }
      expect(written).toEqual([]);
      expect(opened!.readableBy.map((r) => [r.folder, r.who])).toEqual([
        [dir, GROUP],
        [elsewhere, GROUP],
      ]);
      expect(said).toEqual([describeHomeReader(opened!.readableBy[0]!, true)]);
      // What the Nodal folder keeps closed is named from the registry its
      // folders are made from, never from a list written apart; what stays
      // readable is what Nodal did not create there (#1295).
      expect(said[0]).toBe(
        `The folder ${dir} can be read by ${GROUP}: an entry set on the folder itself lets ` +
          `them read it ((A;OICI;0x1200a9;;;${GROUP})). Nodal leaves such entries as they are. ` +
          "Nodal's secret files and every folder Nodal creates in it (pg-data, logs, pids, " +
          'workspaces, checkpoints, sandbox, tool-cache, renderer, launch-claims, whatsapp, ' +
          `bench) carry their own permissions and stay closed to ${GROUP}; what Nodal did not ` +
          'create in this folder can be read by them. To close the folder, remove that entry ' +
          'in its Properties, Security tab.',
      );
      expect(Object.keys(NODAL_HOME_FOLDERS)).toEqual(NODAL_HOME_FOLDER_NAMES);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: inherited entries let Users in: made private, and the deny, CREATOR OWNER, OWNER RIGHTS and the account’s other entry set on it are still there',
    () => {
      openFolder(user);
      const dir = join(user, 'home');
      mkdirSync(dir);
      const me = currentSid();
      for (const grant of [
        ['/deny', '*S-1-5-32-546:(OI)(CI)R'],
        ['/grant', '*S-1-3-0:(OI)(CI)(IO)F'],
        ['/grant', '*S-1-3-4:(RC)'],
        ['/grant', `*${me}:(R)`],
      ]) {
        execFileSync(windowsTool('icacls.exe'), [dir, ...grant], {
          stdio: 'ignore',
          windowsHide: true,
        });
      }
      expect(folderSddl(dir)).toContain('(A;OICIID;FR;;;BU)');
      _forgetPrivateFoldersForTests();
      const opened = openNodalHome({ NODALAI_HOME: dir }, user);
      expect(opened.madePrivate.map((c) => c.path)).toEqual([dir]);
      const after = folderSddl(dir);
      expect(privateFolderFault(after, me)).toBeNull();
      // Protected: nothing inherited any more, Users gone with it.
      expect(after).toMatch(/D:PAI/);
      expect(after).not.toContain(';BU)');
      // What was set on it is all still there.
      for (const kept of ['(D;OICI;FR;;;BG)', '(A;OICIIO;FA;;;CO)', '(A;;RC;;;OW)']) {
        expect(after).toContain(kept);
      }
      expect(after).toMatch(new RegExp(`\\(A;;FR;;;(${me}|LA)\\)`));
    },
  );

  // The same path to the reader and to the writer, resolved once: here the
  // tools are doubled (nothing is set on this machine), and what each call is
  // given is what is checked. The real write through a junction is the test
  // after this one, on CI Windows.
  it.skipIf(process.platform !== 'win32')(
    'Windows: the folder named by a junction is resolved once: the reader and every icacls.exe call get the folder it leads to (tools doubled)',
    () => {
      const target = join(user, 'real home');
      mkdirSync(target);
      const link = join(user, 'home by a junction');
      symlinkSync(target, link, 'junction');
      const real = realpathSync(target);
      const ME = 'S-1-5-21-1-2-3-1001';
      const OPEN = `O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`;
      const SHUT = `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
      const read: string[] = [];
      const written: string[][] = [];
      const exec = vi.mocked(execFileSync);
      const passThrough = exec.getMockImplementation()!;
      exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
        if (/(^|[\\/])icacls\.exe$/i.test(file)) {
          written.push([...args]);
          return '';
        }
        const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        const paths = env?.['NODAL_PRIVATE_PATHS'];
        if (paths === undefined) return passThrough(file, args, options as never);
        const [folder, ...files] = paths.split('\n');
        read.push(folder!);
        return [
          `"host\\me","${ME}"`,
          written.length > 0 ? SHUT : OPEN,
          ...files.map(() => '-'),
        ].join('\r\n');
      }) as typeof execFileSync);
      let opened: ReturnType<typeof openNodalHome>;
      try {
        _forgetPrivateFoldersForTests();
        opened = openNodalHome({ NODALAI_HOME: link }, user);
      } finally {
        exec.mockImplementation(passThrough);
      }
      expect(read).toEqual([real, real]);
      expect(written.map((args) => [args[0], args[1]])).toEqual([
        [real, '/grant:r'],
        [real, '/inheritance:r'],
      ]);
      expect(opened.madePrivate.map((c) => c.path)).toEqual([link]);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: the Nodal folder named by a junction: the folder it leads to is read and made private, the junction itself left as it was',
    () => {
      openFolder(user);
      const target = join(user, 'real home');
      mkdirSync(target);
      const link = join(user, 'home by a junction');
      symlinkSync(target, link, 'junction');
      const linkBefore = folderSddl(link);
      _forgetPrivateFoldersForTests();
      const opened = openNodalHome({ NODALAI_HOME: link }, user);
      // Said with the name the person gave it.
      expect(opened.madePrivate.map((c) => c.path)).toEqual([link]);
      expect(folderSddl(target)).toMatch(PRIVATE_FOLDER_SDDL);
      expect(folderSddl(link)).toBe(linkBefore);
      // What is written through the junction lands in the private folder. An
      // ordinary file: a secret file written by hand, inheriting, would be
      // given its own list at the next opening (private-folder.ts, `fileDaclFault`).
      writeFileSync(join(link, 'notes.txt'), 'n');
      expect(folderSddl(join(target, 'notes.txt'))).toMatch(
        /D:AI(\(A;ID;FA;;;(SY|BA|S-1-5-21-[0-9-]+|LA)\)){3}$/,
      );
      // Read again by a new process: private, nothing written.
      _forgetPrivateFoldersForTests();
      expect(openNodalHome({ NODALAI_HOME: link }, user).madePrivate).toEqual([]);
    },
  );
});

// The folders of Nodal inside its folder (its registry, NODAL_HOME_FOLDERS)
// carry their own list (SECRET-002, #1295): created in a Nodal folder that
// lets another account read it, they would inherit that entry. Those there are
// opened WITH the Nodal folder, in the same reading (`makeNodalHomePrivate`),
// by the rule of the Nodal folder itself; those asked for (`create`) and
// missing are created once it is accepted.
describe('the folders of Nodal inside its folder carry their own list, opened with it in one reading @cap:installer-et-demarrer/moteur', () => {
  /** A Nodal folder whose own entry lets Users read it (Windows), or 0755 (POSIX). */
  function readableHome(): string {
    if (process.platform === 'win32') makeFolderPrivate(user);
    const home = join(user, 'home');
    mkdirSync(home);
    openFolder(home);
    _forgetPrivateFoldersForTests();
    _forgetSaidReadersForTests();
    return home;
  }
  function said(run: () => void): string[] {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      run();
      return warn.mock.calls.map((c) => String(c[0]));
    } finally {
      warn.mockRestore();
    }
  }
  const open = (home: string): void => {
    openNodalHome({ NODALAI_HOME: home }, user, undefined, { create: NODAL_HOME_FOLDER_NAMES });
  };
  /** The lines that name `dir` as a folder Nodal made private. */
  const madeOf = (lines: string[], dir: string): string[] =>
    lines.filter((l) => l.startsWith(`Nodal made ${dir} private`));

  it('created in a Nodal folder others can read: private from the start, the read entry not handed down, nothing said of them', () => {
    const home = readableHome();
    const lines = said(() => open(home));
    expect(readdirSync(home).sort()).toEqual([...NODAL_HOME_FOLDER_NAMES].sort());
    for (const name of NODAL_HOME_FOLDER_NAMES) {
      const dir = join(home, name);
      expect(madeOf(lines, dir)).toEqual([]);
      if (process.platform === 'win32') {
        expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
        expect(folderSddl(dir)).not.toContain(';BU)');
      } else {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
      }
    }
  });

  // The sequence of a first start in a Nodal folder that carries a read entry
  // set on it, its config there (inheriting that entry), its three folders not
  // yet created: every call to the tools, in order, with what each was given.
  it.skipIf(process.platform !== 'win32')(
    'Windows: opened step by step: the folder and its secret files read in one call, read again once the config got its list; then every folder of the registry created, read in one call, read again once cut',
    () => {
      const home = readableHome();
      writeFileSync(join(home, 'config.json'), '{}');
      const me = currentSid();
      const exec = vi.mocked(execFileSync);
      exec.mockClear();
      open(home);
      const calls = exec.mock.calls.flatMap(([file, args, options]): string[][] => {
        if (/powershell\.exe$/i.test(String(file))) {
          const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
          return [['read', ...String(env?.['NODAL_PRIVATE_PATHS']).split('\n')]];
        }
        if (/icacls\.exe$/i.test(String(file))) {
          const a = args as readonly string[];
          return [['icacls', a[0]!, ...a.slice(1)]];
        }
        return [];
      });
      // The folder as the tools are given it (resolved once); its secret files
      // as they are named, present or not.
      const folder = realpathSync(home);
      const files = secretStateFiles({ NODALAI_HOME: home }, user).map((f) => resolve(f));
      const config = resolve(join(home, 'config.json'));
      const own = NODAL_HOME_FOLDER_NAMES.map((name) => realpathSync(join(home, name)));
      expect(calls).toEqual([
        // 1. The folder (its read entry left: nothing written to it) and its
        //    secret files; its folders are not there yet.
        ['read', folder, ...files],
        // 2. The config inherits the read entry: it gets its own list.
        ['icacls', config, '/grant:r', `*${me}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'],
        ['icacls', config, '/inheritance:r'],
        // 3. Read again, the folder with its files.
        ['read', folder, ...files],
        // 4. The folder accepted, its folders created: read in one call.
        ['read', ...own],
        // 5. Each inherits the read entry: its three entries set, then cut.
        ...own.flatMap((f) => [
          [
            'icacls',
            f,
            '/grant:r',
            `*${me}:(OI)(CI)F`,
            '*S-1-5-18:(OI)(CI)F',
            '*S-1-5-32-544:(OI)(CI)F',
          ],
          ['icacls', f, '/inheritance:r'],
        ]),
        // 6. Read again, all in one call.
        ['read', ...own],
      ]);
      // Opened again in this process: nothing read, nothing written.
      exec.mockClear();
      open(home);
      expect(
        exec.mock.calls.filter(([file]) => /(powershell|icacls)\.exe$/i.test(String(file))),
      ).toEqual([]);
    },
  );

  it('already there and readable by others (created before, by a plain mkdir): made private, and the change said with what there was', () => {
    const home = readableHome();
    const dir = join(home, 'pg-data');
    mkdirSync(dir, { mode: 0o755 });
    if (process.platform !== 'win32') chmodSync(dir, 0o755);
    const lines = madeOf(
      said(() => open(home)),
      dir,
    );
    expect(lines).toHaveLength(1);
    if (process.platform === 'win32') {
      expect(lines[0]).toContain('(A;OICIID;FR;;;BU)');
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(lines[0]).toContain('mode 755');
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    // Opened again in a new process: private, nothing written, nothing said of it.
    _forgetPrivateFoldersForTests();
    expect(
      madeOf(
        said(() => open(home)),
        dir,
      ),
    ).toEqual([]);
  });

  it('the runner and the dashboard open the folders that exist, and create none', () => {
    const home = readableHome();
    mkdirSync(join(home, 'logs'), { mode: 0o755 });
    if (process.platform !== 'win32') chmodSync(join(home, 'logs'), 0o755);
    said(() => openNodalHome({ NODALAI_HOME: home }, user));
    expect(existsSync(join(home, 'pg-data'))).toBe(false);
    expect(existsSync(join(home, 'pids'))).toBe(false);
    if (process.platform === 'win32') {
      expect(folderSddl(join(home, 'logs'))).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(statSync(join(home, 'logs')).mode & 0o777).toBe(0o700);
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: an entry set on one of them lets Users modify it: Nodal does not start, that folder named, nothing changed in any of them',
    () => {
      const home = readableHome();
      const dir = join(home, 'logs');
      mkdirSync(dir);
      openFolder(dir, 0o755, 'M');
      const before = { home: folderSddl(home), dir: folderSddl(dir) };
      let err: unknown = null;
      try {
        open(home);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect((err as Error).message).toContain(`The folder ${dir} is not private`);
      expect((err as Error).message).toContain('do more than read it (BU');
      expect({ home: folderSddl(home), dir: folderSddl(dir) }).toEqual(before);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: an entry set on one of them lets Users read it: left, and said for that folder alone, without naming what stays closed',
    () => {
      const home = readableHome();
      const dir = join(home, 'pg-data');
      mkdirSync(dir);
      makeFolderPrivate(dir);
      openFolder(dir);
      _forgetPrivateFoldersForTests();
      _forgetSaidReadersForTests();
      const lines = said(() => open(home)).filter((l) => l.includes(`The folder ${dir} `));
      expect(lines).toEqual([
        describeFolderReader({ folder: dir, who: 'BU', entry: '(A;OICI;FR;;;BU)' }),
      ]);
      expect(lines[0]).not.toContain('stay closed');
    },
  );
});

// #1295: every first-level folder Nodal makes in its folder is a folder of its
// registry (NODAL_HOME_FOLDERS), made by ONE path, `nodalHomeFolder`, through
// the gate of the Nodal folder. Each one there is given its own list at every
// opening. What lies BELOW one of them, and what Nodal did not create in its
// folder, is neither read, judged nor changed; a folder moved by its variable
// is the person's.
describe('the folders of the Nodal home are made by one path, nodalHomeFolder (#1295) @cap:installer-et-demarrer/moteur', () => {
  /** A Nodal folder whose own entry hands Users a read entry down (Windows), or 0755 (POSIX). */
  function readableHome(): string {
    if (process.platform === 'win32') makeFolderPrivate(user);
    const home = join(user, 'home');
    mkdirSync(home);
    openFolder(home);
    _forgetPrivateFoldersForTests();
    _forgetSaidReadersForTests();
    return home;
  }
  /** What Windows keeps on `path` (its access list), or its mode. */
  const permissionsOf = (path: string): string =>
    process.platform === 'win32' ? folderSddl(path) : (statSync(path).mode & 0o777).toString(8);
  /** The entries set on `path` itself, not handed down to it. */
  const ownEntries = (sddl: string): string[] =>
    [...sddl.matchAll(/\((A|D);([A-Z]*);[^)]*\)/g)]
      .filter((m) => !m[2]!.includes('ID'))
      .map((m) => m[0]);
  /** Every path the permission tools were given while `run` ran: read, written, or chmod. */
  function pathsTouched(run: () => void): string[] {
    const exec = vi.mocked(execFileSync);
    const chmod = vi.mocked(chmodSync);
    exec.mockClear();
    chmod.mockClear();
    run();
    return [
      ...exec.mock.calls.flatMap(([file, args, options]): string[] => {
        if (/powershell\.exe$/i.test(String(file))) {
          const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
          const paths = env?.['NODAL_PRIVATE_PATHS'];
          return paths === undefined ? [] : paths.split('\n');
        }
        if (/icacls\.exe$/i.test(String(file))) return [String((args as readonly string[])[0])];
        return [];
      }),
      ...chmod.mock.calls.map(([p]) => String(p)),
    ];
  }

  it('the registry: eleven names, five of them moved by a variable', () => {
    expect(NODAL_HOME_FOLDER_NAMES).toEqual([
      'pg-data',
      'logs',
      'pids',
      'workspaces',
      'checkpoints',
      'sandbox',
      'tool-cache',
      'renderer',
      'launch-claims',
      'whatsapp',
      'bench',
    ]);
    expect(
      NODAL_HOME_FOLDER_NAMES.flatMap((n) => {
        const e: { movedBy?: string } = NODAL_HOME_FOLDERS[n];
        return e.movedBy === undefined ? [] : [[n, e.movedBy]];
      }),
    ).toEqual([
      ['workspaces', 'NODALAI_WORKSPACES_ROOT'],
      ['checkpoints', 'NODALAI_CHECKPOINTS_ROOT'],
      ['sandbox', 'NODALAI_SANDBOX_DIR'],
      ['tool-cache', 'NODALAI_TOOL_CACHE_ROOT'],
      ['renderer', 'NODALAI_RENDERER_DIR'],
    ]);
  });

  it('only a name of the registry can be asked for: the first segment is checked by its type', () => {
    const names: readonly NodalHomeFolder[] = NODAL_HOME_FOLDER_NAMES;
    // @ts-expect-error -- a folder the product does not create is not a name of the registry
    const notOne: NodalHomeFolder = 'pg-data-copy';
    expect(names).not.toContain(notOne);
  });

  it('every folder of the registry, missing: created by nodalHomeFolder with its own list, in a Nodal folder that hands a read entry down', () => {
    const home = readableHome();
    for (const name of NODAL_HOME_FOLDER_NAMES) {
      const dir = nodalHomeFolder(name, { NODALAI_HOME: home }, user);
      expect(dir).toBe(join(home, name));
      if (process.platform === 'win32') {
        expect(folderSddl(dir), name).toMatch(PRIVATE_FOLDER_SDDL);
        expect(folderSddl(dir), name).not.toContain(';BU)');
      } else {
        expect(statSync(dir).mode & 0o777, name).toBe(0o700);
      }
      // What is put in it inherits its list, not the Nodal folder's.
      writeFileSync(join(dir, 'new.txt'), 'n');
      if (process.platform === 'win32') {
        expect(folderSddl(join(dir, 'new.txt')), name).not.toContain(';BU)');
      }
    }
    expect(readdirSync(home).sort()).toEqual([...NODAL_HOME_FOLDER_NAMES].sort());
  });

  it('a folder of the registry already there is handed back without a reading: each opening of the Nodal folder reads those there', () => {
    const home = readableHome();
    mkdirSync(join(home, 'bench'));
    expect(
      pathsTouched(() => {
        expect(nodalHomeFolder('bench', { NODALAI_HOME: home }, user)).toBe(join(home, 'bench'));
      }),
    ).toEqual([]);
  });

  // POSIX: a Nodal folder this account cannot make private belongs to someone
  // else, which a test cannot make without root.
  it.skipIf(process.platform !== 'win32')(
    'Windows: a Nodal folder that cannot be private: nodalHomeFolder refuses as the start does, and creates nothing',
    () => {
      const home = readableHome();
      openFolder(home, 0o755, 'M');
      _forgetPrivateFoldersForTests();
      let err: unknown = null;
      try {
        nodalHomeFolder('launch-claims', { NODALAI_HOME: home }, user);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect(existsSync(join(home, 'launch-claims'))).toBe(false);
    },
  );

  it("a folder moved by its variable is the person's: its path handed back; nothing created, read or changed there, nor in the Nodal folder", () => {
    const moved = NODAL_HOME_FOLDER_NAMES.flatMap((name) => {
      const e: { movedBy?: string } = NODAL_HOME_FOLDERS[name];
      return e.movedBy === undefined ? [] : [{ name, variable: e.movedBy }];
    });
    expect(moved.length).toBe(5);
    for (const { name, variable } of moved) {
      const home = join(user, `home-${name}`);
      const there = join(user, `there-${name}`);
      mkdirSync(there);
      openFolder(there);
      const before = permissionsOf(there);
      const absent = join(user, `absent-${name}`);
      const touched = pathsTouched(() => {
        expect(nodalHomeFolder(name, { NODALAI_HOME: home, [variable]: there }, user)).toBe(there);
        expect(nodalHomeFolder(name, { NODALAI_HOME: home, [variable]: absent }, user)).toBe(
          absent,
        );
      });
      expect(touched, name).toEqual([]);
      expect(permissionsOf(there), name).toBe(before);
      expect(existsSync(absent), name).toBe(false);
      expect(existsSync(home), name).toBe(false);
    }
  });

  it('every folder of the registry already there, inheriting a read entry: each given its own list; what was set BELOW it, and a folder Nodal did not create, neither read nor changed, and the opening not refused', () => {
    const home = readableHome();
    const deep = new Map<string, string>();
    for (const name of NODAL_HOME_FOLDER_NAMES) {
      const dir = join(home, name);
      const below = join(dir, 'x', 'y');
      mkdirSync(below, { recursive: true });
      writeFileSync(join(dir, 'old.txt'), 'old');
      writeFileSync(join(below, 'kept.txt'), 'kept');
      // Set on a descendant by another program: Users may MODIFY it. On the
      // folder itself, such an entry refuses the start; below it, it is the
      // other program's business.
      if (process.platform === 'win32') {
        execFileSync(windowsTool('icacls.exe'), [below, '/grant', '*S-1-5-32-545:(OI)(CI)M'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        chmodSync(dir, 0o755);
        chmodSync(below, 0o777);
      }
      deep.set(below, permissionsOf(below));
    }
    // A folder the product does not create (a copy of a database, a bench trial).
    const foreign = join(home, 'pg-data-copy');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'dump.sql'), 'x');
    if (process.platform !== 'win32') chmodSync(foreign, 0o755);
    const foreignBefore = permissionsOf(foreign);

    let opened: ReturnType<typeof openNodalHome> | undefined;
    const touched = pathsTouched(() => {
      // As the runner and the dashboard open it: nothing asked to be created.
      opened = openNodalHome({ NODALAI_HOME: home }, user);
    });

    expect(opened!.madePrivate.map((c) => c.path).sort()).toEqual(
      NODAL_HOME_FOLDER_NAMES.map((n) => join(home, n)).sort(),
    );
    // Only the Nodal folder and the folders of its registry were given to the tools.
    const given = new Set(touched.map((p) => resolve(p).toLowerCase()));
    for (const p of given) {
      expect(
        [home, ...NODAL_HOME_FOLDER_NAMES.map((n) => join(home, n))]
          .map((q) => resolve(realpathSync(q)).toLowerCase())
          .includes(p) || !existsSync(p),
        p,
      ).toBe(true);
    }
    expect(permissionsOf(foreign)).toBe(foreignBefore);
    for (const name of NODAL_HOME_FOLDER_NAMES) {
      const dir = join(home, name);
      const below = join(dir, 'x', 'y');
      if (process.platform === 'win32') {
        expect(folderSddl(dir), name).toMatch(PRIVATE_FOLDER_SDDL);
        // The file that was there lost the entry it inherited.
        expect(folderSddl(join(dir, 'old.txt')), name).not.toContain(';BU)');
        // The descendant keeps every entry set on it, the modify entry
        // included; the read entry it inherited is gone with its folder's.
        const after = folderSddl(below);
        expect(ownEntries(after), name).toEqual(ownEntries(deep.get(below)!));
        expect(
          ownEntries(after).some((e) => e.endsWith(';;;BU)')),
          name,
        ).toBe(true);
        expect(after, name).not.toMatch(/\(A;[A-Z]*ID[A-Z]*;[^;]*;;;BU\)/);
      } else {
        expect(statSync(dir).mode & 0o777, name).toBe(0o700);
        expect(permissionsOf(below), name).toBe(deep.get(below));
      }
      expect(readFileSync(join(below, 'kept.txt'), 'utf-8')).toBe('kept');
    }
  });
});

// Measures #1217 prints in the CI Windows jobs that run this file (an ordinary
// account; PowerShell in constrained language mode): read in their logs, and
// asserted only on what they must hold.
describe('measures printed by the permission jobs (#1217) @cap:installer-et-demarrer/moteur', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..', '..', '..');

  it.skipIf(process.platform !== 'win32')(
    'Windows: an opening as the CLI does it, in a process of its own: a new Nodal folder, then the same one at the next start; its duration and its PowerShell calls',
    () => {
      // tsx is not a dependency of this package; the CLI's runs the fixture.
      const tsx = pathToFileURL(
        createRequire(join(repoRoot, 'apps', 'cli', 'package.json')).resolve('tsx'),
      ).href;
      const home = join(user, 'timed home');
      const open = (): { ms: number; powershell: number; icacls: number } => {
        const r = spawnSync(
          process.execPath,
          [
            '--import',
            tsx,
            join(here, 'fixtures', 'time-nodal-home-opening.fixture.ts'),
            home,
            user,
          ],
          { encoding: 'utf-8', windowsHide: true, timeout: 300_000 },
        );
        if (r.status !== 0) throw new Error(`the opening failed (${r.status}): ${r.stderr}`);
        return JSON.parse(r.stdout.trim().split(/\r?\n/).pop()!) as {
          ms: number;
          powershell: number;
          icacls: number;
        };
      };
      const created = open();
      const next = open();
      console.warn(
        `MEASURE #1217 opening of the Nodal folder, its three folders created: ${created.ms} ms, ` +
          `${created.powershell} PowerShell call(s), ${created.icacls} icacls.exe call(s); ` +
          `the next start: ${next.ms} ms, ${next.powershell} PowerShell call(s), ` +
          `${next.icacls} icacls.exe call(s)`,
      );
      // The first opening depends on what the temporary folder hands down (2
      // readings when nothing has to be written, more after a write): printed
      // only. The next start, whatever that folder: one reading, nothing written.
      expect({ powershell: next.powershell, icacls: next.icacls }).toEqual({
        powershell: 1,
        icacls: 0,
      });
    },
    600_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: how a folder that carries an entry for a group is named, by Get-Acl and by icacls.exe (printed, for a ticket)',
    () => {
      const dir = join(user, 'named');
      mkdirSync(dir);
      openFolder(dir);
      const ps = spawnSync(
        join(windowsTool('WindowsPowerShell'), 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$ErrorActionPreference = "Stop"; $ExecutionContext.SessionState.LanguageMode; (Get-Acl -LiteralPath $env:NAMED_DIR).AccessToString',
        ],
        { encoding: 'utf-8', windowsHide: true, env: { ...process.env, NAMED_DIR: dir } },
      );
      const ic = spawnSync(windowsTool('icacls.exe'), [dir], {
        encoding: 'utf-8',
        windowsHide: true,
      });
      console.warn(
        `MEASURE #1217 names. Get-Acl AccessToString (exit ${ps.status}):\n${ps.stdout}${ps.stderr}` +
          `\nicacls.exe (exit ${ic.status}):\n${ic.stdout}${ic.stderr}`,
      );
      // icacls.exe names the group whatever the language mode: the premise of the print.
      expect(ic.status).toBe(0);
      expect(ic.stdout).toMatch(/\\Users:\(OI\)\(CI\)/);
    },
  );
});

// The permissions are written by several writes (the folder, then each secret
// file; a chmod per path on POSIX). A refusal that comes after the writing
// began says which paths were being set, what they were, that some may already
// be the new ones and that nothing was undone. It promises nothing about the
// next start: on a disk that keeps no per-user permissions every start is
// refused the same way. What to do comes with the code: move the folder for a
// folder that cannot be private, try again for a tool past its bound.
describe('a change of permissions that does not finish says what it was changing @cap:installer-et-demarrer/moteur', () => {
  /** A Nodal folder and its config, both open to other accounts. */
  function wideHome(): { dir: string; config: string } {
    const dir = join(user, 'wide home');
    mkdirSync(dir);
    const config = join(dir, 'config.json');
    writeFileSync(config, '{}');
    widen(dir, 0o755);
    widen(config, 0o644);
    _forgetPrivateFoldersForTests();
    return { dir, config };
  }

  function refusalWith(how: PermissionWriteInterruption, dir: string): NodalHomeNotPrivateError {
    const putBack = interruptPermissionWrite(how, dir, {
      execFileSync: vi.mocked(execFileSync),
      chmodSync: vi.mocked(chmodSync),
    });
    let err: unknown = null;
    try {
      openNodalHome({ NODALAI_HOME: dir }, user);
    } catch (e) {
      err = e;
    } finally {
      putBack();
    }
    expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
    return err as NodalHomeNotPrivateError;
  }

  function expectTheUnfinishedChange(message: string, dir: string, config: string): void {
    expect(message).toContain(`Nodal was setting the permissions of ${dir} (they were: `);
    expect(message).toContain(`${config} (they were: `);
    expect(message).toContain('some of them may already be the new ones, and nothing was undone');
    expect(message).not.toMatch(/next (start|opening)|what is missing/);
    expect(message).not.toContain('Could not check');
  }

  it('a write that fails after the folder: the paths, what they were, the folder already changed, and the tool named, not the folder blamed', () => {
    const { dir, config } = wideHome();
    const err = refusalWith('fail', dir);
    expect(err.code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
    expect(err.message).toContain(`Could not finish making the folder ${dir} private`);
    expect(err.message).toContain(
      process.platform === 'win32'
        ? 'icacls.exe failed while setting the permissions: '
        : 'setting its permissions failed: EPERM',
    );
    expectTheUnfinishedChange(err.message, dir, config);
    expect(err.message).toContain(
      'Nodal did not start: it does not run from a folder whose permissions it could not finish setting.',
    );
    expect(err.message).not.toContain('is not private');
    expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    // Really half done: the folder is private, the config is not yet.
    if (process.platform === 'win32') {
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
      expect(privateFileFault(folderSddl(config), currentSid())).not.toBeNull();
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(config).mode & 0o777).toBe(0o644);
    }
    // Once the write goes through, the next opening sets what is missing.
    openNodalHome({ NODALAI_HOME: dir }, user);
    if (process.platform === 'win32') {
      expect(privateFileFault(folderSddl(config), currentSid())).toBeNull();
    } else {
      expect(statSync(config).mode & 0o777).toBe(0o600);
    }
  });

  it('a write that leaves a path as it was (a disk that keeps no permissions): the reading after names it, says to move the folder, promises nothing', () => {
    const { dir, config } = wideHome();
    const err = refusalWith('skip', dir);
    expect(err.code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    expect(err.message).toContain('read again after Nodal set the permissions');
    expect(err.message).toContain(config);
    expectTheUnfinishedChange(err.message, dir, config);
    expect(err.message).toContain(PRIVATE_FOLDER_ADVICE);
    expect(err.message).not.toContain('Try again');
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: the call that sets the permissions does not answer within its bound: it says it could not finish setting, never that it could not check',
    () => {
      const { dir, config } = wideHome();
      const err = refusalWith('hang', dir);
      expect(err.code).toBe('PRIVATE_FOLDER_TOOL_TIMEOUT');
      expect(err.message).toContain(`Could not finish making the folder ${dir} private`);
      expect(err.message).toContain('while setting the permissions');
      expect(err.message).toContain(
        'Nodal did not start: it does not run from a folder whose permissions it could not finish setting.',
      );
      expectTheUnfinishedChange(err.message, dir, config);
      expect(err.message).toContain('Try again once the machine is less busy.');
      expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    },
  );
});

// A folder or a secret file that belongs to another account: its owner follows
// it when it is copied, restored or moved, so the disk advice (move the folder)
// would repair nothing. The refusal has its own code and its own remedy, from
// the plan to the message, for a folder and for a file, on Windows and POSIX.
describe('a path of another owner is refused with its own remedy, not the disk advice @cap:installer-et-demarrer/moteur', () => {
  const ME = 'S-1-5-21-1-2-3-1001';
  const OTHER = 'S-1-5-21-1-2-3-1002';
  const PRIVATE = `D:PAI(A;OICI;FA;;;${ME})`;
  const cases: [string, string, Reading][] = [
    [
      'Windows, a secret file',
      `C:\\n\\secrets.key: its owner is ${OTHER}`,
      {
        me: ME,
        folder: { sddl: `O:${ME}${PRIVATE}` },
        files: new Map([['C:\\n\\secrets.key', { sddl: `O:${OTHER}D:PAI(A;;FA;;;${ME})` }]]),
      },
    ],
    [
      'Windows, the folder',
      `its owner is ${OTHER}`,
      { me: ME, folder: { sddl: `O:${OTHER}${PRIVATE}` }, files: new Map() },
    ],
    [
      'POSIX, a secret file',
      'C:\\n\\secrets.key: it belongs to user 0',
      {
        me: 1000,
        folder: { uid: 1000, mode: 0o700 },
        files: new Map([['C:\\n\\secrets.key', { uid: 0, mode: 0o600 }]]),
      },
    ],
    [
      'POSIX, the folder',
      'it belongs to user 1001',
      { me: 1000, folder: { uid: 1001, mode: 0o700 }, files: new Map() },
    ],
  ];
  for (const [name, says, reading] of cases) {
    it(`${name}: PRIVATE_FOLDER_OTHER_OWNER, the path and its owner named, the owner's remedy, no disk advice`, () => {
      const plan = planPrivacy('C:\\n', reading);
      expect(plan).toEqual({
        refuse: expect.stringContaining(says),
        code: 'PRIVATE_FOLDER_OTHER_OWNER',
      });
      const { refuse, code } = plan as { refuse: string; code: 'PRIVATE_FOLDER_OTHER_OWNER' };
      const err = new NodalHomeNotPrivateError(new PrivateFolderError(code, 'C:\\n', refuse));
      expect(err.code).toBe('PRIVATE_FOLDER_OTHER_OWNER');
      expect(err.message).toContain(
        `The folder C:\\n is not private to the account running Nodal: ${refuse}.`,
      );
      expect(err.message).toContain(
        'Nodal did not start: a path it keeps private belongs to another account.',
      );
      expect(err.message).toContain(PRIVATE_FOLDER_OWNER_ADVICE);
      expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
      expect(err.message).not.toContain('NODALAI_HOME');
    });
  }
});

// An entry set on a secret FILE that Nodal cannot remove (its account is an
// alias of SDDL whose SID Nodal does not know): the remedy is that file's
// Properties, never the folder's, and never another folder, which would start
// Nodal without its key.
it('Windows, an entry set on a secret file for an alias Nodal cannot name: PRIVATE_FOLDER_FILE_ENTRIES, the file and the entry named, the remedy of the file, no other folder @cap:installer-et-demarrer/moteur', () => {
  const ME = 'S-1-5-21-1-2-3-1001';
  const key = 'C:\\n\\secrets.key';
  const plan = planPrivacy('C:\\n', {
    me: ME,
    folder: { sddl: `O:${ME}D:PAI(A;OICI;FA;;;${ME})` },
    files: new Map([[key, { sddl: `O:${ME}D:PAI(A;;FA;;;${ME})(A;;FW;;;DU)` }]]),
  });
  expect(plan).toEqual({
    refuse: expect.stringContaining(`${key}: an entry set on the file lets DU in`),
    code: 'PRIVATE_FOLDER_FILE_ENTRIES',
  });
  const { refuse, code } = plan as { refuse: string; code: 'PRIVATE_FOLDER_FILE_ENTRIES' };
  const err = new NodalHomeNotPrivateError(new PrivateFolderError(code, 'C:\\n', refuse));
  expect(err.message).toContain(refuse);
  expect(err.message).toContain(PRIVATE_FILE_ENTRY_ADVICE);
  expect(err.message).not.toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
  expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
  expect(err.message).not.toContain('NODALAI_HOME');
  expect(err.message).not.toContain('another folder');
});

function currentSid(): string {
  return /"(S-1-[0-9-]+)"\s*$/.exec(
    execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf-8',
      windowsHide: true,
    }).trim(),
  )![1]!;
}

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
    { encoding: 'utf-8', windowsHide: true, env: { ...process.env, SDDL_OF: dir } },
  ).trim();
}
