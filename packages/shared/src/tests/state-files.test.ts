// state-files.test.ts — the rule every state file follows: replaced whole,
// last good copy kept, an unusable file is an error and is never written over.
//
// Every case works on a real folder in the temporary directory, with a name
// that holds a space and non-ASCII characters, and asserts the BYTES on disk.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RENAME_RETRY_MS,
  StateFileError,
  createStateFile,
  lastGoodCopyPath,
  masterKeyFilePath,
  nodalConfigPath,
  processesFilePath,
  PRIVATE_FOLDER_ENTRIES_ADVICE,
  readStateFile,
  replaceStateFile,
  type StateFileSpec,
} from '../state-files';
import {
  _forgetPrivateFoldersForTests,
  _setSystemToolTimeoutForTests,
  makeFolderPrivate,
  planFoldersPrivacy,
  windowsReadings,
  makeFoldersPrivate,
  PrivateFolderError,
  planPrivacy,
  privateFileFault,
  privateFolderFault,
  PRIVATE_FOLDER_ADVICE,
  PRIVATE_FOLDER_OWNER_ADVICE,
  PRIVATE_FILE_ENTRY_ADVICE,
  type FolderReader,
  type Reading,
} from '../private-folder';
import { NodalHomeNotPrivateError } from '../nodal-instances';
import { interruptPermissionWrite } from './fixtures/interrupted-permission-write';

// The tool a write of permissions runs, as a pass-through spy: one test cuts
// it while it sets a folder (fixtures/interrupted-permission-write.ts).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

/** A JSON object with a `n` number: small enough to read, strict enough to refuse. */
const COUNTER: StateFileSpec<{ n: number }> = {
  label: 'The test counter',
  parse: (text) => {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== 'object' || v === null || typeof (v as { n?: unknown }).n !== 'number') {
      throw new Error('it has no number "n"');
    }
    return v as { n: number };
  },
  kind: 'keeps-last-good',
  // The rule of a file without a secret: written wherever its folder is.
  carriesSecret: false,
  recovery: 'Recover it the test way.',
};

const NO_COPY: StateFileSpec<{ n: number }> = { ...COUNTER, kind: 'single-copy' };

/** A record of what can be found again by looking (`kind: 'derived'`). */
const DERIVED: StateFileSpec<{ n: number }> = { ...COUNTER, kind: 'derived' };

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-state-'));
  // A space and non-ASCII characters, as a real profile folder can have.
  dir = join(root, 'Dossier de Zoë 名前');
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function catchError(fn: () => unknown): StateFileError {
  try {
    fn();
  } catch (err) {
    if (err instanceof StateFileError) return err;
    throw err;
  }
  throw new Error('expected a StateFileError, nothing was thrown');
}

describe('readStateFile @cap:installer-et-demarrer/moteur', () => {
  it('answers null for an absent file, and only then', () => {
    expect(readStateFile(join(dir, 'state.json'), COUNTER)).toBeNull();
  });

  it('refuses an EMPTY file: present and invalid, never absent', () => {
    const file = join(dir, 'state.json');
    writeFileSync(file, '');
    const err = catchError(() => readStateFile(file, COUNTER));
    expect(err.code).toBe('STATE_FILE_INVALID');
    expect(readFileSync(file, 'utf-8')).toBe('');
  });

  it('refuses a file that cannot be read (a folder in its place) as unreadable', () => {
    const file = join(dir, 'state.json');
    mkdirSync(file);
    expect(catchError(() => readStateFile(file, COUNTER)).code).toBe('STATE_FILE_UNREADABLE');
  });

  it('names the file, says nothing was changed, and points at the last good copy', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    replaceStateFile(file, '{"n":2}', COUNTER);
    writeFileSync(file, '{"n":2,}');
    const err = catchError(() => readStateFile(file, COUNTER));
    expect(err.path).toBe(file);
    expect(err.message).toContain(file);
    expect(err.message).toContain('is not valid');
    expect(err.message).toContain('Nothing was changed');
    expect(err.message).toContain(lastGoodCopyPath(file));
    expect(err.message).not.toContain('Recover it the test way.');
  });

  it('gives the file’s own recovery when it keeps no copy', () => {
    const file = join(dir, 'state.json');
    writeFileSync(file, 'not json');
    const err = catchError(() => readStateFile(file, NO_COPY));
    expect(err.message).toContain('Recover it the test way.');
  });
});

describe('replaceStateFile @cap:installer-et-demarrer/moteur', () => {
  it('writes the new bytes and keeps the previous version as the last good copy', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    expect(existsSync(lastGoodCopyPath(file))).toBe(false);
    replaceStateFile(file, '{"n":2}', COUNTER);
    expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
    expect(readFileSync(lastGoodCopyPath(file), 'utf-8')).toBe('{"n":1}');
    replaceStateFile(file, '{"n":3}', COUNTER);
    expect(readFileSync(lastGoodCopyPath(file), 'utf-8')).toBe('{"n":2}');
  });

  it('the last good copy restores a working file', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    replaceStateFile(file, '{"n":2}', COUNTER);
    writeFileSync(file, '{');
    writeFileSync(file, readFileSync(lastGoodCopyPath(file)));
    expect(readStateFile(file, COUNTER)).toEqual({ n: 1 });
  });

  it('keeps no copy for a file that declares none', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', NO_COPY);
    replaceStateFile(file, '{"n":2}', NO_COPY);
    expect(existsSync(lastGoodCopyPath(file))).toBe(false);
  });

  it('never writes content its own reader would refuse', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    const err = catchError(() => replaceStateFile(file, '{"n":"one"}', COUNTER));
    expect(err.code).toBe('STATE_FILE_INVALID');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
  });

  it('never writes over an existing file that is unusable, and leaves it byte-identical', () => {
    const file = join(dir, 'state.json');
    const broken = Buffer.from('{"n": 1,,}');
    writeFileSync(file, broken);
    const err = catchError(() => replaceStateFile(file, '{"n":2}', COUNTER));
    expect(err.code).toBe('STATE_FILE_INVALID');
    expect(readFileSync(file).equals(broken)).toBe(true);
    expect(existsSync(lastGoodCopyPath(file))).toBe(false);
  });

  it('a DERIVED file that is unusable is still refused by its reader, and replaced by a writer, with no copy', () => {
    const file = join(dir, 'state.json');
    const broken = Buffer.from('{"n": 1,,}');
    writeFileSync(file, broken);
    expect(catchError(() => readStateFile(file, DERIVED)).code).toBe('STATE_FILE_INVALID');
    replaceStateFile(file, '{"n":2}', DERIVED);
    expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
    expect(existsSync(lastGoodCopyPath(file))).toBe(false);
  });

  it('the files that are not derived keep refusing to write over an unusable file', () => {
    for (const spec of [COUNTER, NO_COPY]) {
      const file = join(dir, `${spec.kind}.json`);
      const broken = Buffer.from('{"n": 1,,}');
      writeFileSync(file, broken);
      expect(catchError(() => replaceStateFile(file, '{"n":2}', spec)).code).toBe(
        'STATE_FILE_INVALID',
      );
      expect(readFileSync(file).equals(broken)).toBe(true);
    }
  });

  it('leaves no temporary file behind', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    replaceStateFile(file, '{"n":2}', COUNTER);
    expect(readdirSync(dir).sort()).toEqual(['state.json', 'state.json.last-good']);
  });

  it('a failure at the seam (before the rename) leaves the old file whole and no temporary', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    const err = catchError(() =>
      replaceStateFile(file, '{"n":2}', COUNTER, {
        beforeRename: () => {
          throw new Error('disk gone');
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_WRITE_FAILED');
    expect(err.message).toContain('Nothing was changed');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a replace that fails on the target leaves the last good copy as it was: "nothing was changed" is true', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    replaceStateFile(file, '{"n":2}', COUNTER);
    const err = catchError(() =>
      replaceStateFile(file, '{"n":3}', COUNTER, {
        beforeRename: () => {
          throw new Error('held by a scanner');
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_WRITE_FAILED');
    expect(err.message).toContain('Nothing was changed');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
    // The copy still holds the version BEFORE the current one, as it did.
    expect(readFileSync(lastGoodCopyPath(file), 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a failure after the target was saved says so: saved, and the last good copy is older', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    replaceStateFile(file, '{"n":2}', COUNTER);
    const err = catchError(() =>
      replaceStateFile(file, '{"n":3}', COUNTER, {
        beforeLastGood: () => {
          throw new Error('disk full');
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_LAST_GOOD_STALE');
    expect(err.message).toContain(`${file} was saved`);
    expect(err.message).toContain(lastGoodCopyPath(file));
    expect(err.message).not.toContain('Nothing was changed');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":3}');
    expect(readFileSync(lastGoodCopyPath(file), 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('createStateFile @cap:installer-et-demarrer/moteur', () => {
  it('creates a file that was absent', () => {
    const file = join(dir, 'new.json');
    createStateFile(file, '{"n":7}', COUNTER);
    expect(readStateFile(file, COUNTER)).toEqual({ n: 7 });
    expect(readdirSync(dir)).toEqual(['new.json']);
  });

  it('refuses when anything is already there, and leaves it untouched', () => {
    const file = join(dir, 'new.json');
    writeFileSync(file, 'theirs');
    const err = catchError(() => createStateFile(file, '{"n":7}', COUNTER));
    expect(err.code).toBe('STATE_FILE_EXISTS');
    expect(readFileSync(file, 'utf-8')).toBe('theirs');
    expect(readdirSync(dir)).toEqual(['new.json']);
  });
});

describe('where the state files live, on every OS path form @cap:installer-et-demarrer/moteur', () => {
  it('Windows paths, with a space and non-ASCII characters in the home', () => {
    const env = { NODALAI_HOME: 'C:\\Users\\Zoë Lefèvre\\Nodal données' };
    expect(nodalConfigPath(env, 'C:\\Users\\x', 'win32')).toBe(
      'C:\\Users\\Zoë Lefèvre\\Nodal données\\config.json',
    );
    expect(masterKeyFilePath(env, 'C:\\Users\\x', 'win32')).toBe(
      'C:\\Users\\Zoë Lefèvre\\Nodal données\\secrets.key',
    );
    expect(processesFilePath(env, 'C:\\Users\\x', 'win32')).toBe(
      'C:\\Users\\Zoë Lefèvre\\Nodal données\\pids\\processes.json',
    );
  });

  it('POSIX paths, and NODALAI_CONFIG_PATH moving the config alone', () => {
    const env = { NODALAI_HOME: '/home/zoë/Nodal data', NODALAI_CONFIG_PATH: '/etc/nodal/c.json' };
    expect(nodalConfigPath(env, '/home/zoë', 'linux')).toBe('/etc/nodal/c.json');
    expect(masterKeyFilePath(env, '/home/zoë', 'darwin')).toBe('/home/zoë/Nodal data/secrets.key');
    expect(processesFilePath(env, '/home/zoë', 'linux')).toBe(
      '/home/zoë/Nodal data/pids/processes.json',
    );
  });
});

// ─── A file that carries a secret: only into a private folder ──────────────

/** The same counter, declared as carrying a secret. */
const SECRET: StateFileSpec<{ n: number }> = { ...COUNTER, carriesSecret: true };

/**
 * A Windows tool by its full path: a shell's PATH may put another `whoami`
 * first (Git for Windows ships one that prints the user name alone).
 */
function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

/** Owner and access list of `path`, in SDDL, with this account written `<me>`. */
function sddlOf(path: string): string {
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(
    execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf-8',
      windowsHide: true,
    }).trim(),
  )![1]!;
  const out = execFileSync(
    join(windowsTool('WindowsPowerShell'), 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:SDDL_OF).Sddl'],
    { encoding: 'utf-8', windowsHide: true, env: { ...process.env, SDDL_OF: path } },
  );
  // SDDL writes some accounts by an alias (the built-in Administrator, RID 500,
  // is `LA`: the CI Windows runner): `<me>` too.
  const mine = out.trim().split(sid).join('<me>');
  return /-500$/.test(sid) ? mine.replace(/;;;LA\)/g, ';;;<me>)') : mine;
}

/** The entries of the access list in `sddl`, sorted, and whether it is protected. */
function aclOf(sddl: string): { protectedList: boolean; entries: string[] } {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  return {
    protectedList: (dacl?.[1] ?? '').includes('P'),
    entries: [...(dacl?.[2] ?? '').matchAll(/\(([^)]*)\)/g)].map((m) => m[1] ?? '').sort(),
  };
}

/** What Nodal writes on a folder it makes private: three entries, handed down. */
const PRIVATE_FOLDER_ACL = {
  protectedList: true,
  entries: ['A;OICI;FA;;;<me>', 'A;OICI;FA;;;BA', 'A;OICI;FA;;;SY'],
};

/** What a file created inside such a folder inherits. */
const PRIVATE_FILE_ACL = {
  protectedList: false,
  entries: ['A;ID;FA;;;<me>', 'A;ID;FA;;;BA', 'A;ID;FA;;;SY'],
};

/** What a file that carries a secret carries: its own list, nothing inherited. */
const SECRET_FILE_ACL = {
  protectedList: true,
  entries: ['A;;FA;;;<me>', 'A;;FA;;;BA', 'A;;FA;;;SY'],
};

/**
 * Whether this process runs as an elevated administrator: `net session`
 * answers 0 only to one (its output is localized, its exit code is not).
 */
function elevated(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    execFileSync(windowsTool('net.exe'), ['session'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** Make `folder` readable by others, the way a disk that keeps no per-user permissions leaves it. */
function openToOthers(folder: string, rights: 'R' | 'M' = 'R'): void {
  if (process.platform === 'win32') {
    // What a folder of the temporary directory hands down: its own entries,
    // and the profile's (SYSTEM, Administrators). Granting Users makes it
    // plain: read (`R`), or modify (`M`), set on the folder and handed down.
    execFileSync(windowsTool('icacls.exe'), [folder, '/grant', `*S-1-5-32-545:(OI)(CI)${rights}`], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    chmodSync(folder, 0o755);
  }
}

describe('a file that carries a secret is written only into a private folder @cap:installer-et-demarrer/moteur', () => {
  afterEach(() => {
    _forgetPrivateFoldersForTests();
  });

  it('a folder others can change is refused: nothing written, the old file kept, the folder and the way out named', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, '{"n":1}');
    openToOthers(dir, 'M');
    const err = catchError(() => replaceStateFile(file, '{"n":2}', SECRET));
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(err.message).toContain(
      `Refused to write ${file}: it carries a secret, and its folder ${dir} is not private`,
    );
    expect(err.message).toContain('Nothing secret was written');
    // Windows: Users let modify by an entry set on the folder, which Nodal
    // does not remove; POSIX: a mode, which a disk that keeps permissions fixes.
    expect(err.message).toContain(
      process.platform === 'win32' ? PRIVATE_FOLDER_ENTRIES_ADVICE : PRIVATE_FOLDER_ADVICE,
    );
    expect(err.message).toContain('NODALAI_HOME');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).sort()).toEqual(['config.json']);
    // A creation is refused the same way, and creates nothing.
    expect(
      catchError(() => createStateFile(join(dir, 'secrets.key'), '{"n":7}', SECRET)).code,
    ).toBe('STATE_FILE_NOT_PRIVATE');
    expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
  });

  // The tools are doubled here (nothing is set on this machine): what each
  // icacls.exe call meets is what is checked. A file created in a folder that
  // hands down a read entry is readable by that reader until its list is set,
  // and a handle opened then keeps reading what is written later (measured on
  // CI Windows, #1217): the new file is held with share mode 0 meanwhile, and
  // empty. The flag is libuv's, not published by Node: this test is its proof.
  // An opening of several folders writes them one after the other, then reads
  // them again in one call. Whatever stops it after the first write (a write
  // that fails, the reading after that fails, or finds a folder still open),
  // the refusal names every folder written so far, its paths and what they
  // were. Tools doubled: nothing is set on this machine.
  describe.skipIf(process.platform !== 'win32')(
    'Windows: a refusal after the first write names every folder written (tools doubled)',
    () => {
      const ME = 'S-1-5-21-1-2-3-1001';
      const OPEN = `O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`;
      const SET = `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;

      /** Open two folders with the tools doubled; the refusal it ends with. */
      function refusalOpening(how: {
        icaclsFailsOn?: string;
        readingAfter: ((paths: string[]) => string[]) | 'fails';
        /** Secret files read with the second folder. */
        filesOfB?: readonly string[];
      }): PrivateFolderError {
        const a = join(dir, 'a');
        const b = join(dir, 'b');
        mkdirSync(a);
        mkdirSync(b);
        const exec = vi.mocked(execFileSync);
        const passThrough = exec.getMockImplementation()!;
        let readings = 0;
        exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
          if (/(^|[\\/])icacls\.exe$/i.test(file)) {
            if (how.icaclsFailsOn !== undefined && args[0] === realpathSync(how.icaclsFailsOn)) {
              throw Object.assign(new Error(`Command failed: ${file}`), {
                status: 5,
                stderr: 'stopped by the test',
              });
            }
            return '';
          }
          const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
          const paths = env?.['NODAL_PRIVATE_PATHS'];
          if (paths === undefined) return passThrough(file, args, options as never);
          readings += 1;
          const asked = paths.split('\n');
          if (readings === 1) return [`"host\\me","${ME}"`, ...asked.map(() => OPEN)].join('\r\n');
          if (how.readingAfter === 'fails') {
            throw Object.assign(new Error(`Command failed: ${file}`), {
              status: 1,
              stderr: 'the reader stopped',
            });
          }
          return [`"host\\me","${ME}"`, ...how.readingAfter(asked)].join('\r\n');
        }) as typeof execFileSync);
        try {
          _forgetPrivateFoldersForTests();
          makeFoldersPrivate([
            { dir: a },
            { dir: b, files: (how.filesOfB ?? []).map((n) => join(b, n)) },
          ]);
        } catch (e) {
          return e as PrivateFolderError;
        } finally {
          exec.mockImplementation(passThrough);
        }
        throw new Error('the opening was not refused');
      }

      /** Both folders named, with what they were. */
      function expectBothNamed(err: PrivateFolderError): void {
        expect(err).toBeInstanceOf(PrivateFolderError);
        expect(err.phase).toBe('setting');
        for (const name of ['a', 'b']) {
          expect(err.reason).toContain(
            `${join(dir, name)} (they were: D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME}))`,
          );
        }
        expect(err.reason).toContain(
          'some of them may already be the new ones, and nothing was undone',
        );
      }

      it('a write that fails on the second folder: both named, the first one written', () => {
        const err = refusalOpening({ icaclsFailsOn: join(dir, 'b'), readingAfter: () => [] });
        expect(err.code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
        expect(err.folder).toBe(join(dir, 'b'));
        expectBothNamed(err);
      });

      it('the reading after the writes fails: both named', () => {
        const err = refusalOpening({ readingAfter: 'fails' });
        expect(err.code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
        expect(err.reason).toContain('the reader stopped');
        expectBothNamed(err);
      });

      it('the reading after finds the second folder still open: both named, the fault said', () => {
        const err = refusalOpening({ readingAfter: () => [SET, OPEN] });
        expect(err.code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
        expect(err.folder).toBe(join(dir, 'b'));
        expect(err.reason).toContain('read again after Nodal set the permissions');
        expectBothNamed(err);
        // What is left to change is the disk's doing: the disk advice.
        expect(new NodalHomeNotPrivateError(err).message).toContain(PRIVATE_FOLDER_ADVICE);
      });

      // The reading after the writes says the cause it reads, with its code,
      // and so its remedy: something changed between the write and the
      // reading (another process of the account, an administrator), or a
      // call answered 0 without doing what it was asked.
      const OTHER = 'S-1-5-21-1-2-3-1002';
      const causes: [string, Parameters<typeof refusalOpening>[0], string, string][] = [
        [
          'another owner',
          { readingAfter: () => [SET, `O:${OTHER}D:PAI(A;OICI;FA;;;${ME})`] },
          'PRIVATE_FOLDER_OTHER_OWNER',
          PRIVATE_FOLDER_OWNER_ADVICE,
        ],
        [
          'an entry set on the folder that lets another account change it',
          { readingAfter: () => [SET, `${SET}(A;OICI;0x1301bf;;;BU)`] },
          'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
          PRIVATE_FOLDER_ENTRIES_ADVICE,
        ],
        [
          'an entry on a secret file for an alias Nodal cannot name',
          {
            filesOfB: ['secrets.key'],
            readingAfter: () => [SET, SET, `O:${ME}D:PAI(A;;FA;;;${ME})(A;;FW;;;DU)`],
          },
          'PRIVATE_FOLDER_FILE_ENTRIES',
          PRIVATE_FILE_ENTRY_ADVICE,
        ],
      ];
      for (const [cause, how, code, advice] of causes) {
        it(`the reading after finds ${cause}: its own code and remedy, both folders named`, () => {
          const err = refusalOpening(how);
          expect(err.code).toBe(code);
          expect(err.folder).toBe(join(dir, 'b'));
          expect(err.reason).toContain('read again after Nodal set the permissions');
          expectBothNamed(err);
          const message = new NodalHomeNotPrivateError(err).message;
          expect(message).toContain(advice);
          expect(message).not.toContain(PRIVATE_FOLDER_ADVICE);
        });
      }

      it("a secret write whose folder reads, after Nodal set it, as another owner's: STATE_FILE_NOT_PRIVATE with the remedy of that cause", () => {
        const exec = vi.mocked(execFileSync);
        const passThrough = exec.getMockImplementation()!;
        let readings = 0;
        exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
          if (/(^|[\\/])icacls\.exe$/i.test(file)) return '';
          const paths = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env?.[
            'NODAL_PRIVATE_PATHS'
          ];
          if (paths === undefined) return passThrough(file, args, options as never);
          readings += 1;
          const list = readings === 1 ? OPEN : `O:${OTHER}D:PAI(A;OICI;FA;;;${ME})`;
          return [`"host\\me","${ME}"`, ...paths.split('\n').map(() => list)].join('\r\n');
        }) as typeof execFileSync);
        try {
          _forgetPrivateFoldersForTests();
          const file = join(dir, 'new', 'secrets.key');
          const err = catchError(() => createStateFile(file, '{"n":1}', SECRET));
          expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
          expect(err.message).toContain('read again after Nodal set the permissions');
          expect(err.message).toContain(PRIVATE_FOLDER_OWNER_ADVICE);
          expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
          expect(existsSync(file)).toBe(false);
        } finally {
          exec.mockImplementation(passThrough);
        }
      });
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: a new secret file is held with share mode 0, empty, while its own list is set: a second opening fails EBUSY (tools doubled)',
    () => {
      const ME = 'S-1-5-21-1-2-3-1001';
      const FOLDER = `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
      const OWN = `O:${ME}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${ME})`;
      const met: { call: string[]; second: string; size: number }[] = [];
      const exec = vi.mocked(execFileSync);
      const passThrough = exec.getMockImplementation()!;
      exec.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
        if (/(^|[\\/])icacls\.exe$/i.test(file)) {
          const target = args[0] ?? '';
          let second = 'opened';
          try {
            closeSync(openSync(target, 'r'));
          } catch (e) {
            second = (e as NodeJS.ErrnoException).code ?? 'no code';
          }
          met.push({ call: [...args], second, size: statSync(target).size });
          return '';
        }
        const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        const paths = env?.['NODAL_PRIVATE_PATHS'];
        if (paths === undefined) return passThrough(file, args, options as never);
        const [, ...files] = paths.split('\n');
        return [
          `"host\\me","${ME}"`,
          FOLDER,
          ...files.map((f) => (existsSync(f) ? OWN : '-')),
        ].join('\r\n');
      }) as typeof execFileSync);
      const file = join(dir, 'config.json');
      try {
        replaceStateFile(file, '{"n":1}', SECRET);
      } finally {
        exec.mockImplementation(passThrough);
      }
      expect(met.map((m) => m.call.slice(1))).toEqual([
        ['/grant:r', `*${ME}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'],
        ['/inheritance:r'],
      ]);
      for (const m of met) {
        // The temporary file the config becomes, not the config itself.
        expect(m.call[0]).toMatch(/config\.json\.\d+\.[0-9a-f]{12}\.tmp$/);
        expect(m.second).toBe('EBUSY');
        expect(m.size).toBe(0);
      }
      expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
      expect(readdirSync(dir)).toEqual(['config.json']);
    },
  );

  it('a file without a secret is written there all the same, with no permission work', () => {
    openToOthers(dir);
    const file = join(dir, 'processes.json');
    replaceStateFile(file, '{"n":3}', DERIVED);
    expect(readFileSync(file, 'utf-8')).toBe('{"n":3}');
  });

  it('a folder Nodal creates for a secret is created private, and the file in it is private from its creation', () => {
    // Under a folder others can open, so that the new folder must be made
    // private (a temporary folder may already be: CI Windows hands down only
    // SYSTEM, Administrators and the account, and then nothing is written).
    openToOthers(dir);
    const home = join(dir, 'new home');
    const file = join(home, 'config.json');
    replaceStateFile(file, '{"n":1}', SECRET);
    replaceStateFile(file, '{"n":2}', SECRET);
    expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
    expect(readFileSync(lastGoodCopyPath(file), 'utf-8')).toBe('{"n":1}');
    if (process.platform === 'win32') {
      // The folder: protected, the three entries handed down to what it holds.
      // The files: their own list, nothing inherited.
      expect(aclOf(sddlOf(home))).toEqual(PRIVATE_FOLDER_ACL);
      for (const f of [file, lastGoodCopyPath(file)]) {
        expect(aclOf(sddlOf(f))).toEqual(SECRET_FILE_ACL);
      }
    } else {
      expect(statSync(home).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(lastGoodCopyPath(file)).mode & 0o777).toBe(0o600);
    }
  });

  it('a folder made private by makeFolderPrivate takes secrets; what it held before is private too', () => {
    // Open by what it inherits (Windows): an entry set on the folder itself
    // would be refused, never removed (nodal-instances.test.ts).
    const home = join(dir, 'home');
    mkdirSync(home);
    const before = join(home, 'already here.txt');
    writeFileSync(before, 'x');
    openToOthers(process.platform === 'win32' ? dir : home);
    makeFolderPrivate(home);
    replaceStateFile(join(home, 'config.json'), '{"n":1}', SECRET);
    expect(readFileSync(join(home, 'config.json'), 'utf-8')).toBe('{"n":1}');
    if (process.platform === 'win32') {
      expect(aclOf(sddlOf(before))).toEqual(PRIVATE_FILE_ACL);
    } else {
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: a folder that already lets in only the account, SYSTEM and Administrators is left as it is: no permission is written',
    () => {
      // A folder of the user's profile inherits exactly that: built here as a
      // folder inside a private one, whose list is inherited, not set on it.
      makeFolderPrivate(dir);
      const inside = join(dir, 'inside');
      mkdirSync(inside);
      const inherited = sddlOf(inside);
      expect(aclOf(inherited)).toEqual({
        protectedList: false,
        entries: ['A;OICIID;FA;;;<me>', 'A;OICIID;FA;;;BA', 'A;OICIID;FA;;;SY'],
      });
      expect(makeFolderPrivate(inside)).toEqual({ changes: [], readers: [] });
      replaceStateFile(join(inside, 'config.json'), '{"n":1}', SECRET);
      // Still inherited: nothing was set on the folder.
      expect(sddlOf(inside)).toBe(inherited);
    },
  );

  it.skipIf(process.platform !== 'win32' || !elevated())(
    'Windows, elevated (CI): a folder owned by another account is refused, and NOTHING in its permissions is changed',
    () => {
      // Only an elevated administrator can give a folder to another owner
      // (here, the Users group): the CI Windows runner is one.
      openToOthers(dir);
      const theirs = join(dir, 'theirs');
      mkdirSync(theirs);
      execFileSync(windowsTool('icacls.exe'), [theirs, '/setowner', '*S-1-5-32-545'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const before = sddlOf(theirs);
      expect(before).toMatch(/^O:BU/);
      let err: unknown = null;
      try {
        makeFolderPrivate(theirs);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PrivateFolderError);
      expect((err as PrivateFolderError).code).toBe('PRIVATE_FOLDER_OTHER_OWNER');
      expect((err as Error).message).toContain('its owner is BU, another account');
      expect((err as Error).message).toContain('nothing was changed');
      expect(sddlOf(theirs)).toBe(before);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: a permission tool that does not answer in time is its own error, and nothing is written',
    () => {
      const home = join(dir, 'slow');
      mkdirSync(home);
      _setSystemToolTimeoutForTests(1);
      try {
        const err = catchError(() =>
          replaceStateFile(join(home, 'config.json'), '{"n":1}', SECRET),
        );
        expect(err.code).toBe('STATE_FILE_TOOL_TIMEOUT');
        expect(err.message).toContain('did not answer within 1 ms');
        expect(err.message).toContain('Nothing secret was written');
      } finally {
        _setSystemToolTimeoutForTests(null);
      }
      expect(readdirSync(home)).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: a new folder whose call that sets the permissions does not answer within its bound says so, and nothing is written',
    () => {
      const parent = join(dir, 'open parent');
      mkdirSync(parent);
      openToOthers(parent);
      const target = join(parent, 'new', 'config.json');
      const putBack = interruptPermissionWrite('hang', join(parent, 'new'), {
        execFileSync: vi.mocked(execFileSync),
        chmodSync: null,
      });
      let err: StateFileError;
      try {
        err = catchError(() => replaceStateFile(target, '{"n":1}', SECRET));
      } finally {
        putBack();
      }
      expect(err.code).toBe('STATE_FILE_TOOL_TIMEOUT');
      expect(err.message).toContain(`Could not finish making the folder of ${target} private`);
      expect(err.message).toContain('while setting the permissions');
      expect(err.message).toContain('Nodal was setting the permissions of');
      expect(err.message).toContain('Nothing secret was written');
      expect(existsSync(target)).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows, measured: a folder this account creates is owned by it, or by Administrators when the account runs elevated; both are accepted',
    () => {
      const isElevated = elevated();
      openToOthers(dir);
      const fresh = join(dir, 'fresh');
      mkdirSync(fresh);
      const owner = /^O:([^:]+?)(?=[GDS]:)/.exec(sddlOf(fresh))?.[1];
      expect({ isElevated, owner }).toEqual({ isElevated, owner: isElevated ? 'BA' : '<me>' });
      makeFolderPrivate(fresh);
      expect(aclOf(sddlOf(fresh))).toEqual(PRIVATE_FOLDER_ACL);
    },
  );
});

describe('privateFolderFault: what Windows writes, read @cap:installer-et-demarrer/moteur', () => {
  const ME = 'S-1-5-21-1-2-3-1001';
  const OTHER = 'S-1-5-21-1-2-3-1002';
  const THREE = `(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
  it('the account, SYSTEM and Administrators only, the account handed full control down: private', () => {
    // What Nodal writes when it protects a folder.
    expect(privateFolderFault(`O:${ME}G:${ME}D:PAI${THREE}`, ME)).toBeNull();
    // What a folder of the user's profile inherits: private with nothing written.
    expect(
      privateFolderFault(
        `O:${ME}G:${ME}D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`,
        ME,
      ),
    ).toBeNull();
    // The account alone; owners SYSTEM and Administrators, by SID or alias.
    expect(privateFolderFault(`O:${ME}D:PAI(A;OICI;FA;;;${ME})`, ME)).toBeNull();
    expect(privateFolderFault(`O:BAG:${ME}D:PAI${THREE}`, ME)).toBeNull();
    expect(privateFolderFault(`O:S-1-5-32-544G:SYD:PAI(A;OICI;0x1f01ff;;;${ME})`, ME)).toBeNull();
    expect(privateFolderFault(`O:SYD:PAI${THREE}`, ME)).toBeNull();
    // LocalSystem and the built-in Administrator are written by their alias.
    expect(privateFolderFault('O:SYG:SYD:PAI(A;OICI;FA;;;SY)', 'S-1-5-18')).toBeNull();
    expect(
      privateFolderFault(
        'O:LAG:LAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)',
        'S-1-5-21-1-2-3-500',
      ),
    ).toBeNull();
    // A deny entry gives nothing to anyone.
    expect(privateFolderFault(`O:${ME}D:PAI(D;OICI;FA;;;BU)${THREE}`, ME)).toBeNull();
    // CREATOR OWNER and OWNER RIGHTS stand for whoever creates or owns: only an
    // account already let in can create there, and the owner is checked.
    expect(privateFolderFault(`O:${ME}D:PAI${THREE}(A;OICIIO;GA;;;CO)(A;;RC;;;OW)`, ME)).toBeNull();
    // An entry set on it that lets another account read, and nothing more: no
    // fault (planPrivacy returns it, to be said).
    for (const who of ['BU', 'AU', 'WD', OTHER]) {
      expect(privateFolderFault(`O:${ME}D:PAI${THREE}(A;OICI;0x1200a9;;;${who})`, ME)).toBeNull();
    }
  });
  it('a file that carries a secret: its owner, nobody else let in, and a list of its own, nothing inherited', () => {
    expect(privateFileFault(`O:${ME}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${ME})`, ME)).toBeNull();
    expect(privateFileFault(`O:${ME}D:PAI(A;;FA;;;${ME})`, ME)).toBeNull();
    // What a file of 0.9.11 carries: what its folder hands down, nobody else in
    // it today, but whatever the folder hands down tomorrow.
    expect(
      privateFileFault(`O:${ME}G:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`, ME),
    ).toContain('it inherits its permissions from its folder instead of carrying its own');
    // Not protected, even with no entry inherited yet.
    expect(privateFileFault(`O:${ME}D:AI(A;;FA;;;${ME})`, ME)).toContain('it inherits');
    expect(privateFileFault(`O:${ME}D:PAI(A;;FA;;;${ME})(A;;FR;;;BU)`, ME)).toContain(
      'lets other accounts in (BU',
    );
    expect(privateFileFault(`O:${OTHER}D:PAI(A;;FA;;;${ME})`, ME)).toContain(
      `its owner is ${OTHER}`,
    );
    // CREATOR OWNER and OWNER RIGHTS may not OWN it.
    expect(privateFileFault(`O:COD:PAI(A;;FA;;;${ME})`, ME)).toContain('its owner is CO');
  });
  it('another owner, another account or group let in, the account not handed down: not private, and said why', () => {
    expect(privateFolderFault(`O:${OTHER}D:PAI${THREE}`, ME)).toContain(`its owner is ${OTHER}`);
    expect(privateFolderFault('O:LAD:PAI(A;OICI;FA;;;LA)', 'S-1-5-21-1-2-3-1001')).toContain(
      'its owner is LA',
    );
    // Users, Authenticated Users, Everyone, another account: let do more than
    // read by an entry set on the folder, or let in at all by an inherited one.
    for (const who of ['BU', 'AU', 'WD', OTHER]) {
      expect(privateFolderFault(`O:${ME}D:PAI${THREE}(A;OICI;0x1301bf;;;${who})`, ME)).toContain(
        `let other accounts do more than read it (${who}`,
      );
      expect(privateFolderFault(`O:${ME}D:AI${THREE}(A;OICIID;FR;;;${who})`, ME)).toContain(
        `entries it inherits from the folder above let other accounts in (${who}`,
      );
    }
    // What a folder at the root of another disk often inherits.
    expect(
      privateFolderFault(
        `O:${ME}D:AI(A;OICIID;FA;;;BA)(A;OICIID;0x1301bf;;;AU)(A;OICIID;FA;;;${ME})`,
        ME,
      ),
    ).toContain('let other accounts in (AU');
    // The account's entry not handed down, or not full control: files created
    // inside would not inherit it.
    expect(privateFolderFault(`O:${ME}D:PAI(A;;FA;;;${ME})(A;OICI;FA;;;SY)`, ME)).toContain(
      'does not hand the account full control down',
    );
    expect(privateFolderFault(`O:${ME}D:PAI(A;OICIIO;FA;;;${ME})`, ME)).toContain(
      'does not hand the account full control down',
    );
    expect(privateFolderFault(`O:${ME}D:PAI(A;OICI;FR;;;${ME})`, ME)).toContain(
      'does not hand the account full control down',
    );
    expect(privateFolderFault('', ME)).toContain('could not be read');
    // No access list at all: every account may open it.
    expect(privateFolderFault(`O:${ME}D:NO_ACCESS_CONTROL`, ME)).toContain(
      'it has no access list, so every account may open it',
    );
  });
});

describe('planPrivacy: what is read decides what is written @cap:installer-et-demarrer/moteur', () => {
  const ME = 'S-1-5-21-1-2-3-1001';
  const OTHER = 'S-1-5-21-1-2-3-1002';
  const OPEN = `D:AI(A;OICI;FR;;;BU)(A;OICIID;FA;;;${ME})`;
  const NOT_PRIVATE = 'PRIVATE_FOLDER_NOT_PRIVATE';
  const EXPLICIT = 'PRIVATE_FOLDER_EXPLICIT_ENTRIES';
  const OTHER_OWNER = 'PRIVATE_FOLDER_OTHER_OWNER';
  const FILE_ENTRIES = 'PRIVATE_FOLDER_FILE_ENTRIES';
  /** The two icacls.exe calls Nodal may run on a folder, in their order. */
  const SET = (dir: string): string[] => [
    dir,
    '/grant:r',
    `*${ME}:(OI)(CI)F`,
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F',
  ];
  const CUT = (dir: string): string[] => [dir, '/inheritance:r'];
  const folder = (sddl: string, files: [string, string][] = []): Reading => ({
    me: ME,
    folder: { sddl },
    files: new Map(files.map(([p, s]) => [p, { sddl: s }])),
  });

  it('another owner refuses the whole before anything is written, the open list included, with its own code', () => {
    expect(planPrivacy('/n', folder(`O:${OTHER}${OPEN}`))).toEqual({
      refuse: `its owner is ${OTHER}, another account, which could change who may open it`,
      code: OTHER_OWNER,
    });
    expect(
      planPrivacy('/n', { me: 1000, folder: { uid: 1001, mode: 0o755 }, files: new Map() }),
    ).toEqual({
      refuse: 'it belongs to user 1001, not to the user running Nodal (1000)',
      code: OTHER_OWNER,
    });
    // A secret file of another account refuses its folder too.
    expect(
      planPrivacy('/n', {
        me: 1000,
        folder: { uid: 1000, mode: 0o700 },
        files: new Map([['/n/secrets.key', { uid: 0, mode: 0o600 }]]),
      }),
    ).toEqual({
      refuse: '/n/secrets.key: it belongs to user 0, not to the user running Nodal (1000)',
      code: OTHER_OWNER,
    });
  });

  it('POSIX: what is ours and open is changed by its mode, what is private is left alone', () => {
    expect(
      planPrivacy('/n', {
        me: 1000,
        folder: { uid: 1000, mode: 0o755 },
        files: new Map([
          ['/n/config.json', { uid: 1000, mode: 0o600 }],
          ['/n/secrets.key', { uid: 1000, mode: 0o644 }],
        ]),
      }),
    ).toEqual({
      change: ['/n', '/n/secrets.key'],
      why: 'its mode 755 lets other users in; /n/secrets.key: its mode 644 lets other users in',
      icacls: [],
      readers: [],
    });
  });

  // Windows. Each row: the folder's list as read, and what Nodal does: the
  // icacls.exe calls in their order and the readers it leaves (who, as the
  // entry names them), or the refusal, nothing written. Rows marked "read" are
  // lists read on CI Windows (#1217's measures), the account's SID replaced by
  // the test's; "measured shape" is the shape read on a real installation, its
  // group's SID replaced by a made-up one; the others are built.
  const D = 'C:\\n';
  const GROUP = 'S-1-5-21-1-2-3-1010';
  type Done = { readonly calls: readonly (readonly string[])[]; readonly readers?: string[] };
  type Refused = { readonly code: string; readonly says: string };
  const rows: [string, string, Done | Refused][] = [
    [
      'private by inheritance (a folder of the profile, list read): nothing written',
      `O:${ME}G:${ME}D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`,
      { calls: [] },
    ],
    [
      'set private by Nodal: nothing written',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`,
      { calls: [] },
    ],
    [
      'private, with a deny, CREATOR OWNER and OWNER RIGHTS set on it: nothing written',
      `O:${ME}D:PAI(D;OICI;FA;;;BU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;OICIIO;GA;;;CO)(A;;RC;;;OW)`,
      { calls: [] },
    ],
    [
      'a profile folder where a third-party tool set a read entry for its own group (measured shape): nothing written, the group left and returned',
      `O:${ME}G:${ME}D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`,
      { calls: [], readers: [GROUP] },
    ],
    [
      'read entries set on it in every form of read (FR, GR, GX, RC, traverse, inherit-only): nothing written, each left and returned',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;OICI;FR;;;BU)(A;OICIIO;GR;;;AU)(A;;GX;;;WD)(A;;RC;;;${OTHER})(A;;0x100020;;;${GROUP})`,
      { calls: [], readers: ['BU', 'AU', 'WD', OTHER, GROUP] },
    ],
    [
      'an entry set on it that allows nothing (0x0): nothing written, nothing returned',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;;0x0;;;BU)`,
      { calls: [] },
    ],
    [
      'open by inheritance from a folder of the runner (list read): set, then cut',
      `O:BAD:AI(A;OICIID;0x1301bf;;;BU)(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)`,
      { calls: [SET(D), CUT(D)] },
    ],
    [
      'readable only by inheritance: cut all the same, reading included',
      `O:${ME}D:AI(A;OICIID;0x1200a9;;;BU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`,
      { calls: [SET(D), CUT(D)] },
    ],
    [
      'open by inheritance, the account already handed full control on it: set all the same, then cut',
      `O:${ME}D:AI(A;OICI;FA;;;${ME})(A;OICIID;FR;;;BU)(A;OICIID;FA;;;SY)`,
      { calls: [SET(D), CUT(D)] },
    ],
    [
      'a deny, CREATOR OWNER, OWNER RIGHTS and the account’s narrower entry set on it, Users inherited: set, cut, and nothing of them removed',
      `O:${ME}D:AI(D;OICI;FR;;;BG)(A;OICIIO;FA;;;CO)(A;;RC;;;OW)(A;;FR;;;${ME})(A;OICIID;FR;;;BU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)`,
      { calls: [SET(D), CUT(D)] },
    ],
    [
      'every kind of entry set on it, Users and Authenticated Users reading among them, more inherited (list read): set, cut, the two readers left and returned',
      `O:${ME}D:AI(D;OICI;FR;;;BG)(A;OICIIO;FA;;;CO)(A;OICI;FR;;;AU)(A;;FR;;;BU)(A;;FR;;;${ME})(A;OICIID;0x1301bf;;;BU)(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)`,
      { calls: [SET(D), CUT(D)], readers: ['AU', 'BU'] },
    ],
    [
      'protected, nobody else let in, the account without its entry: set only, nothing cut',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      { calls: [SET(D)] },
    ],
    [
      'the account’s entry not handed down to files: set only',
      `O:${ME}D:PAI(A;;FA;;;${ME})(A;OICI;FA;;;SY)`,
      { calls: [SET(D)] },
    ],
    [
      'the profile folder of a new standard account (list read): the entry Windows set for a capability lets it traverse, left and returned',
      `O:${ME}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;;0x100020;;;S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575)`,
      {
        calls: [],
        readers: [
          'S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575',
        ],
      },
    ],
    [
      'an entry set on it lets a group modify (the measured install, had the tool asked for more): refused',
      `O:${ME}G:${ME}D:AI(A;OICI;0x1301bf;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`,
      { code: EXPLICIT, says: `let other accounts do more than read it (${GROUP}: D:AI(` },
    ],
    [
      'entries set on it that do more than read, each alone: full control, generic all or write, write-DAC, take ownership, read plus write-DAC, an unknown right: refused',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;;FA;;;S-1-5-21-1-2-3-2001)(A;;GA;;;S-1-5-21-1-2-3-2002)(A;;GW;;;S-1-5-21-1-2-3-2003)(A;;WD;;;S-1-5-21-1-2-3-2004)(A;;WO;;;S-1-5-21-1-2-3-2005)(A;;0x1240089;;;S-1-5-21-1-2-3-2006)(A;;ZZ;;;S-1-5-21-1-2-3-2007)`,
      {
        code: EXPLICIT,
        says: 'do more than read it (S-1-5-21-1-2-3-2001, S-1-5-21-1-2-3-2002, S-1-5-21-1-2-3-2003, S-1-5-21-1-2-3-2004, S-1-5-21-1-2-3-2005, S-1-5-21-1-2-3-2006, S-1-5-21-1-2-3-2007: D:PAI(',
      },
    ],
    [
      'an object entry set on it, read rights only: refused, its type not known to read',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(OA;;FR;;;BU)`,
      { code: EXPLICIT, says: 'do more than read it (BU: D:PAI(' },
    ],
    [
      'a reader and a modifier set on it: refused, only the modifier named',
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;OICI;FR;;;AU)(A;OICI;0x1301bf;;;BU)`,
      { code: EXPLICIT, says: 'do more than read it (BU: D:PAI(' },
    ],
    [
      'the root of a data drive (read): its owner refuses it first',
      'O:NSG:NSD:(A;;0x1200a9;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;LC;;;BU)(A;CIIO;DC;;;BU)(A;OICI;0x1200a9;;;BU)',
      { code: OTHER_OWNER, says: 'its owner is NS, another account' },
    ],
    [
      'the same root owned by Administrators (CONSTRUCTED from the one read): Users may create in it, refused',
      'O:BAG:SYD:(A;;0x1200a9;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;LC;;;BU)(A;CIIO;DC;;;BU)(A;OICI;0x1200a9;;;BU)',
      {
        code: EXPLICIT,
        says: 'entries set on the folder itself let other accounts do more than read it (BU: D:(',
      },
    ],
    [
      'the root of the system drive (read): its owner refuses it',
      'O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SYD:AI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;;0x1000a1;;;S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176)',
      { code: OTHER_OWNER, says: 'its owner is S-1-5-80-956008885-' },
    ],
    [
      'no access list at all: refused, as a disk that keeps no per-user permissions',
      `O:${ME}D:NO_ACCESS_CONTROL`,
      { code: NOT_PRIVATE, says: 'it has no access list, so every account may open it' },
    ],
  ];
  for (const [name, sddl, expected] of rows) {
    it(`Windows: ${name}`, () => {
      const plan = planPrivacy(D, folder(sddl));
      if ('calls' in expected) {
        expect(plan).toMatchObject({ icacls: expected.calls });
        expect(plan).toMatchObject({ change: expected.calls.length > 0 ? [D] : [] });
        const readers = (plan as { readers: readonly FolderReader[] }).readers;
        expect(readers.map((r) => r.who)).toEqual(expected.readers ?? []);
        // Each reader: the folder as named, and its entry as read, whole.
        for (const r of readers) {
          expect(r.folder).toBe(D);
          expect(sddl).toContain(r.entry);
          expect(r.entry).toMatch(new RegExp(`^\\(A;[A-Z]*;[A-Za-z0-9]+;;;${r.who}\\)$`));
        }
        // Nodal never removes an entry: no call but these two.
        for (const call of (plan as { icacls: readonly (readonly string[])[] }).icacls) {
          expect(['/grant:r', '/inheritance:r']).toContain(call[1]);
        }
      } else {
        expect(plan).toEqual({
          refuse: expect.stringContaining(expected.says),
          code: expected.code,
        });
      }
    });
  }

  /** The calls that give a secret file its own list, in place. */
  const OWN = (file: string): string[][] => [
    [file, '/grant:r', `*${ME}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'],
    [file, '/inheritance:r'],
  ];
  /** The call that removes what an entry set on the file grants `who` (a SID). */
  const REMOVE = (file: string, who: string): string[] => [file, '/remove:g', `*${who}`];

  it('Windows: the folder, then its secret files, in that order; each file given its own list, in place', () => {
    const config = `${D}\\config.json`;
    const key = `${D}\\secrets.key`;
    const plan = planPrivacy(
      D,
      folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`, [
        [config, `O:${ME}D:AI(A;ID;FA;;;${ME})`],
        [key, `O:${ME}D:AI(A;;FR;;;BU)(A;ID;FA;;;${ME})`],
      ]),
    );
    expect(plan).toEqual({
      change: [D, config, key],
      why: expect.stringContaining(
        `; ${config}: it inherits its permissions from its folder instead of carrying its own (D:AI(A;ID;FA;;;${ME})); ${key}: its access list lets other accounts in (BU`,
      ),
      icacls: [SET(D), CUT(D), ...OWN(config), ...OWN(key), REMOVE(key, 'S-1-5-32-545')],
      readers: [],
    });
  });

  // Each row: a secret file's list as read, and the calls that give it its
  // own (in place, its content never rewritten). "measured" rows are the
  // shapes measure 3 read on CI Windows (#1217), SIDs replaced by the test's.
  const fileRows: [string, string, readonly (readonly string[])[]][] = [
    ['its own list already: nothing', `O:${ME}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${ME})`, []],
    [
      'what a 0.9.11 file inherits from a private folder: the two calls',
      `O:${ME}G:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`,
      OWN('C:\\n\\f'),
    ],
    [
      'a read entry inherited from the folder, where someone set it (measured): the two calls, which drop it',
      `O:${ME}D:AI(A;ID;0x1200a9;;;${GROUP})(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`,
      OWN('C:\\n\\f'),
    ],
    [
      'an entry set on the file for another account (measured: the two calls leave it): the two calls, then that entry removed',
      `O:${ME}D:AI(A;;FR;;;${GROUP})(A;ID;0x1200a9;;;${GROUP})(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;FA;;;${ME})`,
      [...OWN('C:\\n\\f'), REMOVE('C:\\n\\f', GROUP)],
    ],
    [
      'its own list, plus an entry set for another account, named by an alias: the two calls, then that entry removed by its SID',
      `O:${ME}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${ME})(A;;FR;;;BU)`,
      [...OWN('C:\\n\\f'), REMOVE('C:\\n\\f', 'S-1-5-32-545')],
    ],
    [
      'owned by Administrators, inheriting: the two calls, the owner left',
      `O:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`,
      OWN('C:\\n\\f'),
    ],
  ];
  for (const [name, sddl, calls] of fileRows) {
    it(`Windows, a secret file: ${name}`, () => {
      const plan = planPrivacy(
        D,
        folder(`O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`, [
          ['C:\\n\\f', sddl],
        ]),
      );
      expect(plan).toMatchObject({
        change: calls.length > 0 ? ['C:\\n\\f'] : [],
        icacls: calls,
      });
    });
  }

  // A repair of a secret file never opens it wider than it was, at any moment:
  // each call it makes only sets the three admitted entries, stops what is
  // inherited, or removes what an entry set on the file grants. A call that
  // would let the folder's entries in again (`/reset`, `/inheritance:e`) is
  // never one of them, whatever the file carries; so a repair cut after any
  // call leaves the file at most as open as it was.
  it('Windows, a secret file: every call of its repair only narrows it, whoever its entries name', () => {
    const lists = [
      `O:${ME}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${ME})(A;;0x40000;;;${GROUP})`,
      `O:${ME}D:PAI(A;;FA;;;${ME})(A;;FW;;;${OTHER})(A;;FR;;;WD)(A;;0x100;;;AU)`,
      `O:${ME}D:AI(A;;FW;;;${GROUP})(A;ID;0x1200a9;;;${GROUP})(A;ID;FA;;;${ME})`,
      `O:${ME}D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;${ME})`,
      `O:${ME}D:AI(A;;FA;;;IU)(A;CI;FA;;;${OTHER})(A;ID;FA;;;${ME})`,
    ];
    for (const sddl of lists) {
      const plan = planPrivacy(
        D,
        folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1200a9;;;${GROUP})`, [['C:\\n\\f', sddl]]),
      );
      expect(plan, sddl).toMatchObject({ change: ['C:\\n\\f'] });
      const calls = (plan as { icacls: readonly (readonly string[])[] }).icacls;
      expect(calls.slice(0, 2), sddl).toEqual(OWN('C:\\n\\f'));
      for (const call of calls.slice(2)) {
        expect(call, sddl).toEqual([
          'C:\\n\\f',
          '/remove:g',
          expect.stringMatching(/^\*S-1-\d+(-\d+)+$/),
        ]);
      }
      // Every principal an entry set on the file lets in is removed, by its SID.
      const removed = calls.slice(2).map((c) => c[2]);
      expect(removed, sddl).toEqual([...new Set(removed)]);
    }
    expect(
      (
        planPrivacy(D, folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})`, [['C:\\n\\f', lists[1]!]])) as {
          icacls: readonly (readonly string[])[];
        }
      ).icacls.slice(2),
    ).toEqual([
      REMOVE('C:\\n\\f', OTHER),
      REMOVE('C:\\n\\f', 'S-1-1-0'),
      REMOVE('C:\\n\\f', 'S-1-5-11'),
    ]);
  });

  it('Windows, a secret file: an entry set on it for an alias Nodal cannot turn into a SID refuses, naming it, nothing written', () => {
    const sddl = `O:${ME}D:PAI(A;;FA;;;${ME})(A;;FW;;;DU)`;
    expect(planPrivacy(D, folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})`, [['C:\\n\\f', sddl]]))).toEqual(
      {
        refuse: `C:\\n\\f: an entry set on the file lets DU in, an alias of SDDL that Nodal cannot turn into the SID icacls.exe needs to remove it (D:PAI(A;;FA;;;${ME})(A;;FW;;;DU))`,
        code: FILE_ENTRIES,
      },
    );
  });

  it('Windows: a secret file of another owner refuses its folder, nothing written', () => {
    expect(
      planPrivacy(
        D,
        folder(`O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`, [
          ['C:\\n\\f', `O:${OTHER}D:PAI(A;;FA;;;${ME})`],
        ]),
      ),
    ).toEqual({
      refuse: `C:\\n\\f: its owner is ${OTHER}, another account, which could change who may open it`,
      code: OTHER_OWNER,
    });
  });

  // The state of a real installation of 0.9.11, read on it (#1217), SIDs
  // replaced: the folder protected, the account's full control handed down,
  // and one read entry a third-party tool set for its own group; the database,
  // the logs and the record of processes protected, the account alone; the
  // config and the key inheriting both entries; no last good copy yet.
  it('Windows, the state of a real 0.9.11 installation: the folders untouched, the group returned, each secret file given its own list by the two calls, no /reset', () => {
    const GROUP = 'S-1-5-21-1-2-3-1010';
    const config = `${D}\\config.json`;
    const key = `${D}\\secrets.key`;
    const inherited = `O:${ME}G:${ME}D:AI(A;ID;FA;;;${ME})(A;ID;0x1200a9;;;${GROUP})`;
    expect(
      planPrivacy(
        D,
        folder(`O:${ME}G:${ME}D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1200a9;;;${GROUP})`, [
          [config, inherited],
          [key, inherited],
        ]),
      ),
    ).toEqual({
      change: [config, key],
      why: `${config}: its access list lets other accounts in (${GROUP}: ${inherited.slice(inherited.indexOf('D:'))}); ${key}: its access list lets other accounts in (${GROUP}: ${inherited.slice(inherited.indexOf('D:'))})`,
      icacls: [...OWN(config), ...OWN(key)],
      readers: [{ folder: D, who: GROUP, entry: `(A;OICI;0x1200a9;;;${GROUP})` }],
    });
    for (const sub of ['pg-data', 'logs', 'pids']) {
      const dir = `${D}\\${sub}`;
      expect(planPrivacy(dir, folder(`O:${ME}G:${ME}D:PAI(A;OICI;FA;;;${ME})`, []))).toEqual({
        change: [],
        why: '',
        icacls: [],
        readers: [],
      });
    }
  });

  // Several folders read together (makeFoldersPrivate): the Nodal folder,
  // its own folders, the folder of a config kept elsewhere. One plan each, in
  // the order given; the first refusal refuses the whole, naming its folder.
  // The reader answers one line per path asked, after the account's: counted.
  describe('windowsReadings: one line per path, counted', () => {
    const A = 'C:\\a';
    const B = 'C:\\b';
    const ACCOUNT = `"host\\me","${ME}"`;
    const LIST = `O:${ME}D:PAI(A;OICI;FA;;;${ME})`;
    const folders = [
      { target: A, files: [`${A}\\config.json`], shownAs: A },
      { target: B, files: [], shownAs: B },
    ];

    it('as many lines as paths: each list goes to its path, a file not there is absent', () => {
      expect(
        windowsReadings(folders, [ACCOUNT, `${LIST}(A;;FR;;;BU)`, '-', LIST]).map((r) => ({
          folder: r.folder,
          files: [...r.files],
        })),
      ).toEqual([
        { folder: { sddl: `${LIST}(A;;FR;;;BU)` }, files: [] },
        { folder: { sddl: LIST }, files: [] },
      ]);
    });

    for (const [name, lines, got] of [
      ['one line too few (the last path)', [ACCOUNT, LIST, LIST], 2],
      ['one line too many', [ACCOUNT, LIST, '-', LIST, LIST], 4],
      ['an empty line where a path was answered', [ACCOUNT, LIST, '', LIST], 3],
    ] as const) {
      it(`${name}: the reading failed, with both numbers, nothing taken for a list`, () => {
        let err: unknown = null;
        try {
          windowsReadings(folders, lines);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(PrivateFolderError);
        expect((err as PrivateFolderError).code).toBe('PRIVATE_FOLDER_TOOL_FAILED');
        expect((err as PrivateFolderError).folder).toBe(A);
        expect((err as PrivateFolderError).reason).toContain(
          `the permissions reader gave ${got} line(s) for 3 path(s)`,
        );
      });
    }
  });

  describe('planFoldersPrivacy: several folders, one reading', () => {
    const GROUP = 'S-1-5-21-1-2-3-1010';
    const SUB = `${D}\\pg-data`;
    const ELSEWHERE = 'C:\\cfg';
    const FILE = `${ELSEWHERE}\\config.json`;

    it('the folder left with its reader, a folder created inside that inherits the read: set and cut, the reader returned once', () => {
      const planned = planFoldersPrivacy([
        { dir: D, reading: folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1200a9;;;${GROUP})`) },
        {
          dir: SUB,
          reading: folder(`O:${ME}D:AI(A;OICIID;FA;;;${ME})(A;OICIID;0x1200a9;;;${GROUP})`),
        },
      ]);
      expect(planned).toMatchObject({
        icacls: [SET(SUB), CUT(SUB)],
        readers: [{ folder: D, who: GROUP, entry: `(A;OICI;0x1200a9;;;${GROUP})` }],
      });
      expect('plans' in planned && planned.plans.map((p) => [p.dir, p.plan.change])).toEqual([
        [D, []],
        [SUB, [SUB]],
      ]);
    });

    it('a folder inside with a modify entry set on it refuses the whole, naming it, even when the folder before it had a change to make', () => {
      expect(
        planFoldersPrivacy([
          { dir: D, reading: folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`) },
          { dir: SUB, reading: folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1301bf;;;BU)`) },
        ]),
      ).toEqual({
        refuse: expect.stringContaining('let other accounts do more than read it (BU'),
        code: EXPLICIT,
        dir: SUB,
      });
    });

    it('the calls follow the folders in the order given: the folder, a folder inside, then the secret file of a config kept elsewhere', () => {
      const planned = planFoldersPrivacy([
        { dir: D, reading: folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`) },
        { dir: SUB, reading: folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`) },
        {
          dir: ELSEWHERE,
          folder: 'check',
          reading: folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})`, [
            [FILE, `O:${ME}D:AI(A;ID;FA;;;${ME})`],
          ]),
        },
      ]);
      expect(planned).toMatchObject({
        icacls: [SET(D), CUT(D), SET(SUB), CUT(SUB), ...OWN(FILE)],
        readers: [],
      });
    });

    it('the folder of a config kept elsewhere is only read: a change it would need refuses the whole, naming it', () => {
      expect(
        planFoldersPrivacy([
          { dir: D, reading: folder(`O:${ME}D:PAI(A;OICI;FA;;;${ME})`) },
          {
            dir: ELSEWHERE,
            folder: 'check',
            reading: folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`),
          },
        ]),
      ).toEqual({
        refuse: expect.stringContaining(
          'entries it inherits from the folder above let other accounts in (BU',
        ),
        code: NOT_PRIVATE,
        dir: ELSEWHERE,
      });
    });
  });

  it('a folder read, never changed (a config kept elsewhere): what it would need refuses the whole; its secret files still get their list', () => {
    const open = folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`, [
      ['C:\\n\\f', `O:${ME}D:AI(A;ID;FA;;;${ME})`],
    ]);
    expect(planPrivacy(D, open, D, 'check')).toEqual({
      refuse: expect.stringContaining(
        'entries it inherits from the folder above let other accounts in (BU',
      ),
      code: NOT_PRIVATE,
    });
    const readable = folder(
      `O:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})(A;OICI;FR;;;BU)`,
      [['C:\\n\\f', `O:${ME}D:AI(A;ID;FR;;;BU)(A;ID;FA;;;${ME})`]],
    );
    expect(planPrivacy(D, readable, D, 'check')).toMatchObject({
      change: ['C:\\n\\f'],
      icacls: OWN('C:\\n\\f'),
      readers: [{ folder: D, who: 'BU', entry: '(A;OICI;FR;;;BU)' }],
    });
    // POSIX: a folder open to others refuses the same way, nothing chmod-ed.
    expect(
      planPrivacy(
        '/n',
        { me: 1000, folder: { uid: 1000, mode: 0o755 }, files: new Map() },
        '/n',
        'check',
      ),
    ).toEqual({ refuse: 'its mode 755 lets other users in', code: NOT_PRIVATE });
  });

  it('Windows: a refused folder refuses its files with it: nothing written, not even a file', () => {
    expect(
      planPrivacy(
        D,
        folder(`O:${ME}D:AI(A;OICI;0x1301bf;;;BU)(A;OICIID;FA;;;${ME})`, [
          [`${D}\\secrets.key`, `O:${ME}D:AI(A;;FR;;;BU)(A;ID;FA;;;${ME})`],
        ]),
      ),
    ).toEqual({
      refuse: expect.stringContaining('entries set on the folder itself'),
      code: EXPLICIT,
    });
  });

  it('Windows: a folder named by a junction: the calls go to the folder it leads to, what is said names it as given', () => {
    const plan = planPrivacy(
      'C:\\link',
      folder(`O:${ME}D:AI(A;OICIID;FR;;;BU)(A;OICIID;FA;;;${ME})`),
      'C:\\real',
    );
    expect(plan).toEqual({
      change: ['C:\\link'],
      why: expect.stringContaining('let other accounts in (BU'),
      icacls: [SET('C:\\real'), CUT('C:\\real')],
      readers: [],
    });
  });
});

/**
 * Hold `file` open from another process, the way an antivirus or an indexer
 * does: `Read` lets others read it but not replace it; `None` lets nobody in.
 * `releasedAt` reads when the holder really let go (Unix ms, from the holder
 * itself, written after `Close`), or null when it has not yet.
 */
function holdLocked(
  file: string,
  ms: number,
  share: 'Read' | 'None',
): Promise<{ released: Promise<void>; marker: string; releasedAt: () => number | null }> {
  const marker = join(root, `locked-${Date.now()}`);
  const releasedFile = `${marker}-released`;
  const script =
    `$f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', '${share}');` +
    `[System.IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'x');` +
    `Start-Sleep -Milliseconds ${ms}; $f.Close();` +
    `[System.IO.File]::WriteAllText('${releasedFile.replace(/'/g, "''")}', [string][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())`;
  const releasedAt = (): number | null =>
    existsSync(releasedFile) ? Number(readFileSync(releasedFile, 'utf-8')) : null;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const released = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = (): void => {
      if (existsSync(marker)) return resolve({ released, marker, releasedAt });
      if (Date.now() - started > 20_000) return reject(new Error('the lock was never taken'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

/**
 * Run `act` while another process holds `file` for 600 ms, and give what it
 * returned. What the tests below prove needs the holder to let go within the
 * retry budget, counted from the start of `act`: a holder the machine did not
 * run in time (a loaded runner) leaves that case unplayed, and it is played
 * again, at most three times; a failure while the holder did let go in time
 * is the failure, thrown with both times.
 */
async function onceLetGo<T>(file: string, share: 'Read' | 'None', act: () => T): Promise<T> {
  const late: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lock = await holdLocked(file, 600, share);
    const start = Date.now();
    let failure: unknown = null;
    let result: T | undefined;
    try {
      result = act();
    } catch (err) {
      failure = err;
    }
    await lock.released;
    const letGo = lock.releasedAt();
    if (letGo === null) throw new Error('the holder ended without saying when it let go');
    if (letGo - start < RENAME_RETRY_MS) {
      if (failure !== null) {
        throw new Error(
          `failed though the holder let go ${letGo - start} ms after the start, within the ${RENAME_RETRY_MS} ms budget: ${String(failure)}`,
        );
      }
      return result as T;
    }
    late.push(`${letGo - start} ms`);
  }
  throw new Error(
    `the holder never let go within the ${RENAME_RETRY_MS} ms budget in 3 tries (${late.join(', ')}): the case was not played`,
  );
}

describe.skipIf(process.platform !== 'win32')(
  // `holdLocked` holds the file through .NET ([System.IO.File]::Open), which
  // PowerShell's constrained language mode refuses: the CI Windows job that
  // runs this file in that mode leaves these three out by this title's words.
  // What they check, the retry on a held file, runs no PowerShell.
  'Windows: a file held open by another process (held through .NET: not run in the constrained-language job) @cap:installer-et-demarrer/moteur',
  () => {
    it('is replaced once the other process lets go (bounded retry)', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      await onceLetGo(file, 'Read', () => replaceStateFile(file, '{"n":2}', NO_COPY));
      expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
    }, 60_000);

    it('past the retry budget, fails loud and leaves the old file and no temporary', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      const lock = await holdLocked(file, RENAME_RETRY_MS + 4_000, 'Read');
      const err = catchError(() => replaceStateFile(file, '{"n":2}', NO_COPY));
      await lock.released;
      expect(err.code).toBe('STATE_FILE_WRITE_FAILED');
      expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    }, 30_000);

    it('is read once a process that let nobody in lets go', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      expect(await onceLetGo(file, 'None', () => readStateFile(file, NO_COPY))).toEqual({ n: 1 });
    }, 60_000);
  },
);
