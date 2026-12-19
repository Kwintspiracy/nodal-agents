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
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  _forgetPrivateFoldersForTests,
  _setSystemToolTimeoutForTests,
  makeFolderPrivate,
  type PrivacyChange,
  WORK_FOLDER_PREFIX,
  PRIVATE_FOLDER_ADVICE,
  privateFileFault,
  privateFolderFault,
} from '../private-folder';
import {
  interruptPermissionWrite,
  type PermissionWriteInterruption,
} from './fixtures/interrupted-permission-write';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  NodalHomeNotPrivateError,
  NodalInstancesError,
  nodalInstancesDir,
  openNodalHome,
  readNodalInstances,
  registerNodalInstance,
  unregisterNodalInstance,
} from '../nodal-instances';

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

/** Let Users in on `path` (Windows) or give it `mode` (POSIX): what an older install may have. */
function widen(path: string, mode: number): void {
  if (process.platform === 'win32') {
    const isFolder = statSync(path).isDirectory();
    execFileSync(
      windowsTool('icacls.exe'),
      [path, '/grant', isFolder ? '*S-1-5-32-545:(OI)(CI)R' : '*S-1-5-32-545:R'],
      { stdio: 'ignore', windowsHide: true },
    );
  } else {
    chmodSync(path, mode);
  }
}

describe('openNodalHome makes the folder private, or Nodal does not start @cap:installer-et-demarrer/moteur', () => {
  it('at its creation and at each opening, and says what it changed, with what there was', () => {
    // Under a folder others can open, so that the new folder must be made
    // private (a temporary folder may already be: CI Windows hands down only
    // SYSTEM, Administrators and the account).
    widen(user, 0o755);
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
      expect(change?.before).toContain('(A;OICI;FR;;;BU)');
      expect(change?.after).toMatch(PRIVATE_FOLDER_SDDL);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(change).toEqual({ path: dir, before: 'mode 755', after: 'mode 700' });
    }
    // Private already: read, nothing written, nothing said.
    _forgetPrivateFoldersForTests();
    expect(openNodalHome({ NODALAI_HOME: dir }, user).madePrivate).toEqual([]);
  });

  // The list Nodal gives icacls.exe is written in a working folder created in
  // the Nodal folder itself, which takes its list from it at creation: under a
  // parent whose own list lets another account change what is in it, the
  // working folder is made private before anything is written in it, and
  // removed after.
  it.skipIf(process.platform !== 'win32')(
    'Windows: under a parent folder whose list lets another account modify it: made private, and no working folder left',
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
      expect(readdirSync(dir).filter((n) => n.startsWith(WORK_FOLDER_PREFIX))).toEqual([]);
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
      // What it inherits from the folder, and nothing of its own.
      expect(folderSddl(key)).toMatch(/D:AI(\(A;ID;FA;;;(SY|BA|S-1-5-21-[0-9-]+|LA)\)){3}$/);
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
      widen(user, 0o755);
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

// The permissions are written by several writes (the folder, then each secret
// file; a chmod per path on POSIX). A refusal that comes after the writing
// began says which paths were being set, what they were, that some may already
// be the new ones and that nothing was undone. It promises nothing about the
// next start: on a disk that keeps no per-user permissions every start is
// refused the same way. What to do comes with the code: move the folder for a
// folder that cannot be private, try again for a tool past its bound.
describe('the working folder of a write of permissions @cap:installer-et-demarrer/moteur', () => {
  /** A Nodal folder open to other accounts, so that opening it must write its list. */
  function openHome(): string {
    const dir = join(user, 'home');
    mkdirSync(dir);
    widen(dir, 0o755);
    _forgetPrivateFoldersForTests();
    return dir;
  }

  /**
   * Run `change` on the working folder between its creation and the call
   * that makes it private (`before`), or right after that call (`after`):
   * what another account that can write in the Nodal folder, or another
   * start, could do then.
   */
  function meddle(when: 'before' | 'after', change: (work: string) => void): () => void {
    const exec = vi.mocked(execFileSync);
    const real = exec.getMockImplementation()!;
    exec.mockImplementation(((file: string, args: readonly string[], options: unknown) => {
      const isWorkGrant =
        /(^|[\\/])icacls\.exe$/i.test(file) &&
        args.includes('/grant:r') &&
        (args[0] ?? '').includes(WORK_FOLDER_PREFIX);
      if (isWorkGrant && when === 'before') change(args[0]!);
      const out = real(file, args, options as never);
      if (isWorkGrant && when === 'after') change(args[0]!);
      return out;
    }) as typeof execFileSync);
    return () => exec.mockImplementation(real);
  }

  /** Run `change` on the list file right before the call that sets the folder's list from it. */
  function beforeRestore(change: (list: string) => void): () => void {
    const exec = vi.mocked(execFileSync);
    const real = exec.getMockImplementation()!;
    exec.mockImplementation(((file: string, args: readonly string[], options: unknown) => {
      if (/(^|[\\/])icacls\.exe$/i.test(file) && args[1] === '/restore') change(args[2]!);
      return real(file, args, options as never);
    }) as typeof execFileSync);
    return () => exec.mockImplementation(real);
  }

  function refusal(dir: string, putBack: () => void): NodalHomeNotPrivateError {
    try {
      openNodalHome({ NODALAI_HOME: dir }, user);
    } catch (e) {
      return e as NodalHomeNotPrivateError;
    } finally {
      putBack();
    }
    throw new Error('the opening was not refused');
  }

  const workFolders = (dir: string): string[] =>
    readdirSync(dir).filter((n) => n.startsWith(WORK_FOLDER_PREFIX));

  /**
   * The refusal of a working folder something else changed: named, nothing
   * written in it, the Nodal folder's own list untouched. `outcome`: what
   * became of the working folder, removed (it still had the form Nodal gives
   * one) or left as it is, with what it is.
   */
  function expectRefusedNamingIt(
    err: NodalHomeNotPrivateError,
    dir: string,
    fault: string,
    outcome: 'it was removed' | 'it is no longer there' | { left: string },
  ): void {
    expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
    expect(err.code).toBe('PRIVATE_FOLDER_WORK_FOLDER_REFUSED');
    expect(err.message).toContain(
      `The folder ${dir} holds a working folder Nodal cannot use: the working folder ${join(dir, WORK_FOLDER_PREFIX)}`,
    );
    expect(err.message).toContain(fault);
    expect(err.message).toContain(
      'something other than this start changed it while Nodal was setting the permissions. Nothing was written in it; ' +
        (typeof outcome === 'string'
          ? outcome
          : `it was left as it is (it ${outcome.left}): remove it before starting again`),
    );
    expect(err.message).toContain(
      'Remove the one named above if it is still there, check which other accounts can write in the Nodal folder, then start again.',
    );
    // The remedy for a folder that is not private (move it) is not said.
    expect(err.message).not.toContain('is not private to the account running Nodal:');
    expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    // The Nodal folder's own list was not touched: still open.
    expect(folderSddl(dir)).not.toMatch(PRIVATE_FOLDER_SDDL);
    expect(workFolders(dir)).toHaveLength(typeof outcome === 'string' ? 0 : 1);
  }

  /** A folder holding one file, to see that nothing reaches through a link to it. */
  function targetWithAFile(name: string): string {
    const target = join(user, name);
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'kept');
    return target;
  }

  function expectTargetUntouched(target: string, sddlBefore: string): void {
    expect(folderSddl(target)).toBe(sddlBefore);
    expect(readdirSync(target)).toEqual(['keep.txt']);
    expect(readFileSync(join(target, 'keep.txt'), 'utf-8')).toBe('kept');
  }

  /**
   * A working folder a start that did not finish left: created in `dir`,
   * filled by `fill` (by default its list file, as Nodal leaves it), then
   * aged past the bound of a write (its modification time set back).
   */
  function leftover(
    dir: string,
    fill: (left: string) => void = (l) => writeFileSync(join(l, 'list.txt'), 'x'),
  ): string {
    const left = join(dir, `${WORK_FOLDER_PREFIX}AbC123`);
    mkdirSync(left);
    fill(left);
    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(left, past, past);
    return left;
  }

  function openingError(dir: string): NodalHomeNotPrivateError {
    _forgetPrivateFoldersForTests();
    try {
      openNodalHome({ NODALAI_HOME: dir }, user);
    } catch (e) {
      return e as NodalHomeNotPrivateError;
    }
    throw new Error('the opening was not refused');
  }

  /** A Nodal folder already private, with a working folder left in it. */
  function privateHomeWith(fill?: (left: string) => void): { dir: string; left: string } {
    const dir = join(user, 'home');
    openNodalHome({ NODALAI_HOME: dir }, user);
    return { dir, left: leftover(dir, fill) };
  }

  const LEFT_REFUSED = (left: string, why: string): string =>
    `${left}, named as Nodal names its working folders and older than the bound of a write, ${why}. Nothing was changed in it: remove it, then start again`;

  it.skipIf(process.platform !== 'win32')(
    'Windows: something put in it before it was made private: refused, named, nothing written, and what was put there left as it is',
    () => {
      const dir = openHome();
      const err = refusal(
        dir,
        meddle('before', (work) => writeFileSync(join(work, 'planted.txt'), 'x')),
      );
      expectRefusedNamingIt(err, dir, 'is not empty (it holds planted.txt)', {
        left: 'holds what Nodal does not put in a working folder (planted.txt)',
      });
      const [work] = workFolders(dir);
      expect(readFileSync(join(dir, work!, 'planted.txt'), 'utf-8')).toBe('x');
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: its list opened again after it was made private: refused, named, nothing written, and the empty folder removed',
    () => {
      const dir = openHome();
      const err = refusal(
        dir,
        meddle('after', (work) =>
          execFileSync(windowsTool('icacls.exe'), [work, '/grant', '*S-1-5-32-545:(OI)(CI)M'], {
            stdio: 'ignore',
            windowsHide: true,
          }),
        ),
      );
      expectRefusedNamingIt(
        err,
        dir,
        'is not private to the account running Nodal',
        'it was removed',
      );
    },
  );

  for (const kind of ['junction', 'dir'] as const) {
    it.skipIf(process.platform !== 'win32')(
      `Windows: replaced by a ${kind === 'dir' ? 'directory link' : 'junction'} before it was made private: refused, the link left as it is, and its target and what it holds left as they were`,
      () => {
        const dir = openHome();
        const target = targetWithAFile(`target-${kind}`);
        const targetBefore = folderSddl(target);
        const err = refusal(
          dir,
          meddle('before', (work) => {
            rmdirSync(work);
            symlinkSync(target, work, kind);
          }),
        );
        expectRefusedNamingIt(err, dir, 'is not a real folder (a link or a junction)', {
          left: 'is not a real folder (a link or a junction)',
        });
        expectTargetUntouched(target, targetBefore);
      },
    );
  }

  // A start whose working folder disappears while it uses it (another start
  // removed it: one suspended past the bound of a write) fails at its next
  // step, saying so, and sets no list.
  it.skipIf(process.platform !== 'win32')(
    'Windows: removed by something else after it was made private: refused, it is no longer there, and no list set',
    () => {
      const dir = openHome();
      const err = refusal(
        dir,
        meddle('after', (work) => rmdirSync(work)),
      );
      expectRefusedNamingIt(err, dir, 'is no longer there', 'it is no longer there');
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: removed by something else with its list, right before the call that sets the folder list from it: that call fails, said, and no list set',
    () => {
      const dir = openHome();
      const err = refusal(
        dir,
        beforeRestore((list) => {
          unlinkSync(list);
          rmdirSync(dirname(list));
        }),
      );
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect(err.code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
      expect(err.message).toContain(`Could not finish making the folder ${dir} private`);
      expect(folderSddl(dir)).not.toMatch(PRIVATE_FOLDER_SDDL);
      expect(workFolders(dir)).toEqual([]);
    },
  );

  // Two starts can open the folder at once: the check comes before the start
  // lock. The second one, run here inside the first one's write, must leave
  // the first one's working folder alone, and both must finish: before the
  // first one made it private, and after.
  for (const when of ['before', 'after'] as const) {
    it.skipIf(process.platform !== 'win32')(
      `Windows: two openings at once, the second ${when === 'before' ? 'before the first one working folder is made private' : 'after the first one working folder is made private'}: it leaves that folder alone, and both make the folder private`,
      () => {
        const dir = openHome();
        let second: PrivacyChange[] | null = null;
        let firstWork = '';
        let inner = false;
        const putBack = meddle(when, (work) => {
          if (inner) return;
          inner = true;
          firstWork = work;
          _forgetPrivateFoldersForTests();
          second = makeFolderPrivate(dir);
          expect(existsSync(work)).toBe(true);
        });
        let first: PrivacyChange[];
        try {
          _forgetPrivateFoldersForTests();
          first = makeFolderPrivate(dir);
        } finally {
          putBack();
        }
        expect(second).not.toBeNull();
        expect(second!.map((c) => c.after === 'removed')).toEqual([false]);
        expect(first.map((c) => c.path)).toEqual([dir]);
        expect(firstWork).toContain(WORK_FOLDER_PREFIX);
        expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
        expect(workFolders(dir)).toEqual([]);
      },
    );
  }

  it.skipIf(process.platform !== 'win32')(
    'Windows: one younger than the bound of a write, holding what Nodal does not put there: left as it is, not judged, and the opening goes on',
    () => {
      const dir = join(user, 'home');
      openNodalHome({ NODALAI_HOME: dir }, user);
      const young = join(dir, `${WORK_FOLDER_PREFIX}Young1`);
      mkdirSync(young);
      writeFileSync(join(young, 'other.txt'), 'x');
      _forgetPrivateFoldersForTests();
      const opened = openNodalHome({ NODALAI_HOME: dir }, user);
      expect(opened.madePrivate).toEqual([]);
      expect(readdirSync(young)).toEqual(['other.txt']);
    },
  );

  for (const [holds, fill] of [
    ['its list file', undefined],
    ['nothing (a start cut before it wrote its list)', () => undefined],
  ] as const) {
    it.skipIf(process.platform !== 'win32')(
      `Windows: one a start left, holding ${holds}, whatever its permissions: removed at the next opening, and said`,
      () => {
        const { dir, left } = privateHomeWith(fill);
        // Open to other accounts: what decides is what it holds, not its list.
        widen(left, 0o755);
        utimesSync(left, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
        _forgetPrivateFoldersForTests();
        const warned: string[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation((m: unknown) => {
          warned.push(String(m));
        });
        let opened: ReturnType<typeof openNodalHome>;
        try {
          opened = openNodalHome({ NODALAI_HOME: dir }, user);
        } finally {
          warn.mockRestore();
        }
        expect(opened.madePrivate.map((c) => [c.path, c.after])).toEqual([[left, 'removed']]);
        expect(existsSync(left)).toBe(false);
        expect(warned).toEqual([
          `Nodal removed ${left}: a folder named as Nodal names its working folders, holding nothing or only the list file Nodal writes in one, and older than the bound of a write.`,
        ]);
      },
    );
  }

  for (const kind of ['junction', 'dir'] as const) {
    it.skipIf(process.platform !== 'win32')(
      `Windows: one a start left, holding a ${kind === 'dir' ? 'directory link' : 'junction'}: refused, named, left as it is, and the link's target and what it holds left as they were`,
      () => {
        const target = targetWithAFile(`reached-${kind}`);
        const targetBefore = folderSddl(target);
        const { dir, left } = privateHomeWith((l) => {
          writeFileSync(join(l, 'list.txt'), 'x');
          symlinkSync(target, join(l, 'link'), kind);
        });
        const err = openingError(dir);
        expect(err.code).toBe('PRIVATE_FOLDER_WORK_FOLDER_REFUSED');
        expect(err.message).toContain(
          LEFT_REFUSED(left, 'holds what Nodal does not put in a working folder (link)'),
        );
        expect(readdirSync(left).sort()).toEqual(['link', 'list.txt']);
        expectTargetUntouched(target, targetBefore);
      },
    );
  }

  it.skipIf(process.platform !== 'win32')(
    'Windows: one a start left, whose list.txt is a junction: refused, named, left as it is, and the target left as it was',
    () => {
      const target = targetWithAFile('reached-by-list');
      const targetBefore = folderSddl(target);
      const { dir, left } = privateHomeWith((l) =>
        symlinkSync(target, join(l, 'list.txt'), 'junction'),
      );
      const err = openingError(dir);
      expect(err.code).toBe('PRIVATE_FOLDER_WORK_FOLDER_REFUSED');
      expect(err.message).toContain(
        LEFT_REFUSED(
          left,
          'holds a list.txt that is not an ordinary file (a folder, a link or a junction)',
        ),
      );
      expect(readdirSync(left)).toEqual(['list.txt']);
      expectTargetUntouched(target, targetBefore);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: one a start left, holding a sub-folder, in a folder already private: refused, named, nothing changed in it, nothing said to have been set',
    () => {
      const { dir, left } = privateHomeWith((l) => mkdirSync(join(l, 'sub')));
      const err = openingError(dir);
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect(err.code).toBe('PRIVATE_FOLDER_WORK_FOLDER_REFUSED');
      expect(err.message).toContain(
        `The folder ${dir} holds a working folder Nodal cannot use: ` +
          LEFT_REFUSED(left, 'holds what Nodal does not put in a working folder (sub)'),
      );
      expect(err.message).not.toContain('Before that');
      expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
      expect(readdirSync(left)).toEqual(['sub']);
    },
  );

  // A refusal that comes after Nodal changed permissions carries what it changed.
  it.skipIf(process.platform !== 'win32')(
    'Windows: one a start left, refused after Nodal made the folder private: the refusal says what Nodal changed',
    () => {
      const { dir, left } = privateHomeWith((l) => writeFileSync(join(l, 'other.txt'), 'x'));
      widen(dir, 0o755);
      const err = openingError(dir);
      expect(err.code).toBe('PRIVATE_FOLDER_WORK_FOLDER_REFUSED');
      expect(err.message).toContain(
        LEFT_REFUSED(left, 'holds what Nodal does not put in a working folder (other.txt)'),
      );
      expect(err.message).toContain(
        `Before that: Nodal made ${dir} private to the account running it. Its permissions were: `,
      );
      expect(folderSddl(dir)).toMatch(PRIVATE_FOLDER_SDDL);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'elsewhere than Windows, where Nodal creates no working folder, a folder of that name is not judged, nor said',
    () => {
      const { dir, left } = privateHomeWith((l) => writeFileSync(join(l, 'other.txt'), 'x'));
      _forgetPrivateFoldersForTests();
      const opened = openNodalHome({ NODALAI_HOME: dir }, user);
      expect(opened.madePrivate).toEqual([]);
      expect(readdirSync(left)).toEqual(['other.txt']);
    },
  );
});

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
