// state-files.test.ts — the rule every state file follows: replaced whole,
// last good copy kept, an unusable file is an error and is never written over.
//
// Every case works on a real folder in the temporary directory, with a name
// that holds a space and non-ASCII characters, and asserts the BYTES on disk.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RENAME_RETRY_MS,
  StateFileError,
  assertFolderKeepsPrivateFiles,
  createStateFile,
  isOwnerOnlyDacl,
  lastGoodCopyPath,
  masterKeyFilePath,
  nodalConfigPath,
  processesFilePath,
  readStateFile,
  replaceStateFile,
  type StateFileSpec,
} from '../state-files';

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

// ─── Owner only, before the first byte ──────────────────────────────────────

/**
 * A Windows tool by its full path: a shell's PATH may put another `whoami`
 * first (Git for Windows ships one that prints the user name alone).
 */
function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

/** The ACL of `file` as `icacls` prints it: one `<account>:<rights>` per entry. */
function aclOf(file: string): string[] {
  const out = execFileSync(windowsTool('icacls.exe'), [file], { encoding: 'latin1' });
  const entries: string[] = [];
  for (const [i, raw] of out.split(/\r?\n/).entries()) {
    const line = i === 0 ? raw.slice(file.length) : raw;
    if (line.trim() === '') break;
    entries.push(line.trim());
  }
  return entries;
}

/** `DOMAIN\user`, as `icacls` names the current user. */
function me(): string {
  return execFileSync(windowsTool('whoami.exe'), { encoding: 'latin1' }).trim();
}

describe('every file written is private to its owner BEFORE its first byte @cap:installer-et-demarrer/moteur', () => {
  // An ASCII folder: `icacls` prints in the console code page.
  let aclDir: string;
  beforeEach(() => {
    aclDir = join(root, 'acl');
    mkdirSync(aclDir);
  });

  it('a restriction that fails stops the write: nothing secret written, the old file kept', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    let seen = '';
    const err = catchError(() =>
      replaceStateFile(file, '{"n":2,"secret":"s3cr3t"}', COUNTER, {
        restrictToOwner: (tmp) => {
          seen = readFileSync(tmp, 'utf-8');
          throw new Error('the disk keeps no permissions');
        },
      }),
    );
    expect(seen).toBe('');
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(err.message).toContain(file);
    expect(err.message).toContain('the disk keeps no permissions');
    expect(err.message).toContain('Nothing secret was written');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a creation whose restriction fails creates nothing', () => {
    const file = join(dir, 'new.json');
    const err = catchError(() =>
      createStateFile(file, '{"n":7}', COUNTER, {
        restrictToOwner: () => {
          throw new Error('no ACL here');
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'POSIX: the temporary file is mode 0600 and empty when its first byte comes, and so is the target',
    () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', COUNTER);
      const seen: { mode: number; size: number }[] = [];
      replaceStateFile(file, '{"n":2}', COUNTER, {
        beforeFirstByte: (tmp) => {
          const st = statSync(tmp);
          seen.push({ mode: st.mode & 0o777, size: st.size });
        },
      });
      expect(seen[0]).toEqual({ mode: 0o600, size: 0 });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(lastGoodCopyPath(file)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: the temporary file carries ONLY its owner’s entry, and is empty, when its first byte comes (icacls)',
    () => {
      const file = join(aclDir, 'state.json');
      replaceStateFile(file, '{"n":1}', COUNTER);
      const seen: { acl: string[]; size: number }[] = [];
      replaceStateFile(file, '{"n":2}', COUNTER, {
        beforeFirstByte: (tmp) => seen.push({ acl: aclOf(tmp), size: statSync(tmp).size }),
      });
      const owner = [`${me()}:(F)`.toLowerCase()];
      expect(seen[0]?.size).toBe(0);
      expect(seen[0]?.acl.map((e) => e.toLowerCase())).toEqual(owner);
      // The target and its last good copy are those files, renamed: same ACL.
      expect(aclOf(file).map((e) => e.toLowerCase())).toEqual(owner);
      expect(aclOf(lastGoodCopyPath(file)).map((e) => e.toLowerCase())).toEqual(owner);
      // And a file written plainly in that folder carries something else: what
      // the folder hands down, or the account's default entries.
      writeFileSync(join(aclDir, 'plain.txt'), 'x');
      expect(aclOf(join(aclDir, 'plain.txt')).map((e) => e.toLowerCase())).not.toEqual(owner);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: a created file carries only its owner’s entry (icacls)',
    () => {
      const file = join(aclDir, 'new.json');
      createStateFile(file, '{"n":7}', COUNTER);
      expect(aclOf(file).map((e) => e.toLowerCase())).toEqual([`${me()}:(F)`.toLowerCase()]);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows: in a folder that hands down no entry, the entries the system gives a new file are removed too (icacls)',
    () => {
      // A folder whose own entry is not inheritable: a file created in it gets
      // the account's default entries (itself, Administrators, SYSTEM) as its
      // OWN entries, which removing inheritance does not touch.
      const sid = /"(S-1-[0-9-]+)"\s*$/.exec(
        execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
          encoding: 'utf-8',
        }).trim(),
      )?.[1];
      execFileSync(windowsTool('icacls.exe'), [
        aclDir,
        '/inheritance:r',
        '/grant:r',
        `*${sid}:(F)`,
      ]);
      writeFileSync(join(aclDir, 'plain.txt'), 'x');
      expect(aclOf(join(aclDir, 'plain.txt')).length).toBeGreaterThan(1);
      const owner = [`${me()}:(F)`.toLowerCase()];
      const created = join(aclDir, 'new.json');
      createStateFile(created, '{"n":7}', COUNTER);
      expect(aclOf(created).map((e) => e.toLowerCase())).toEqual(owner);
      const replaced = join(aclDir, 'state.json');
      replaceStateFile(replaced, '{"n":1}', COUNTER);
      replaceStateFile(replaced, '{"n":2}', COUNTER);
      expect(aclOf(replaced).map((e) => e.toLowerCase())).toEqual(owner);
      expect(aclOf(lastGoodCopyPath(replaced)).map((e) => e.toLowerCase())).toEqual(owner);
    },
  );

  it('the Windows check reads the owner in either form SDDL gives it: the SID, or the alias of a well-known account', () => {
    const user = 'S-1-5-21-1111-2222-3333-1001';
    const builtinAdmin = 'S-1-5-21-1111-2222-3333-500';
    // The SID itself, with full control spelled either way.
    expect(isOwnerOnlyDacl(`D:PAI(A;;FA;;;${user})`, user)).toBe(true);
    expect(isOwnerOnlyDacl(`D:P(A;;0x1f01ff;;;${user})`, user)).toBe(true);
    // The aliases SDDL writes for the accounts a process can run as.
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;LA)', builtinAdmin)).toBe(true);
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;LG)', 'S-1-5-21-1111-2222-3333-501')).toBe(true);
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;SY)', 'S-1-5-18')).toBe(true);
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;LS)', 'S-1-5-19')).toBe(true);
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;NS)', 'S-1-5-20')).toBe(true);
    // An alias is this user only when it IS this user.
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;LA)', user)).toBe(false);
    expect(isOwnerOnlyDacl('D:PAI(A;;FA;;;SY)', user)).toBe(false);
    // Anything else than one entry, protected, full control, is refused.
    expect(isOwnerOnlyDacl(`D:PAI(A;;FA;;;${user})(A;;FA;;;SY)`, user)).toBe(false);
    expect(isOwnerOnlyDacl(`D:AI(A;;FA;;;${user})`, user)).toBe(false);
    expect(isOwnerOnlyDacl(`D:PAI(A;;0x1200a9;;;${user})`, user)).toBe(false);
    expect(isOwnerOnlyDacl(`D:PAI(A;ID;FA;;;${user})`, user)).toBe(false);
    expect(isOwnerOnlyDacl('D:PAI', user)).toBe(false);
    expect(isOwnerOnlyDacl('', user)).toBe(false);
  });

  it('a restriction that returns without making the file private is caught: nothing is written', () => {
    const file = join(dir, 'state.json');
    replaceStateFile(file, '{"n":1}', COUNTER);
    const err = catchError(() =>
      replaceStateFile(file, '{"n":2,"secret":"s3cr3t"}', COUNTER, {
        // Says nothing and leaves what the folder (Windows) or a wide mode
        // (POSIX) gave the file: the check after it, not its silence, decides.
        restrictToOwner: (tmp) => {
          if (process.platform !== 'win32') chmodSync(tmp, 0o644);
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: a handle opened on the empty file before it was made private stops the write, and reads nothing',
    () => {
      const file = join(aclDir, 'state.json');
      replaceStateFile(file, '{"n":1}', COUNTER);
      let early: number | null = null;
      let err: StateFileError | null = null;
      let leaked = '';
      try {
        err = catchError(() =>
          replaceStateFile(file, '{"n":2,"secret":"s3cr3t"}', COUNTER, {
            // What another account reading the folder could do: open the new
            // file while it still has the folder's ACL, and keep it open.
            afterCreate: (tmp) => {
              early = openSync(tmp, 'r');
            },
          }),
        );
      } finally {
        if (early !== null) {
          const buf = Buffer.alloc(64);
          leaked = buf.subarray(0, readSync(early, buf, 0, 64, 0)).toString('utf-8');
          closeSync(early);
        }
      }
      expect(leaked).toBe('');
      expect(err?.code).toBe('STATE_FILE_NOT_PRIVATE');
      expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
      expect(readdirSync(aclDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    },
    15_000,
  );
});

/**
 * Hold `file` open from another process, the way an antivirus or an indexer
 * does: `Read` lets others read it but not replace it; `None` lets nobody in.
 */
function holdLocked(
  file: string,
  ms: number,
  share: 'Read' | 'None',
): Promise<{ released: Promise<void>; marker: string }> {
  const marker = join(root, `locked-${Date.now()}`);
  const script =
    `$f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', '${share}');` +
    `[System.IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'x');` +
    `Start-Sleep -Milliseconds ${ms}; $f.Close()`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
  });
  const released = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = (): void => {
      if (existsSync(marker)) return resolve({ released, marker });
      if (Date.now() - started > 20_000) return reject(new Error('the lock was never taken'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

/**
 * `holdLocked`, started from a SYNCHRONOUS seam (the empty file is held while
 * the writer runs): the thread blocks until the other process has the file.
 */
function holdLockedSync(file: string, ms: number, share: 'Read' | 'None'): Promise<void> {
  const marker = join(root, `locked-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const script =
    `$f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', '${share}');` +
    `[System.IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'x');` +
    `Start-Sleep -Milliseconds ${ms}; $f.Close()`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
  });
  const released = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const started = Date.now();
  while (!existsSync(marker)) {
    if (Date.now() - started > 20_000) throw new Error('the file was never held');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return released;
}

describe.skipIf(process.platform !== 'win32')(
  'Windows: a file held open by another process @cap:installer-et-demarrer/moteur',
  () => {
    it('a new file held a moment by another process (an antivirus, an indexer) is written once it lets go', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      let released: Promise<void> = Promise.resolve();
      replaceStateFile(file, '{"n":2,"secret":"s3cr3t"}', NO_COPY, {
        afterCreate: (tmp) => {
          released = holdLockedSync(tmp, 600, 'Read');
        },
      });
      await released;
      expect(readFileSync(file, 'utf-8')).toBe('{"n":2,"secret":"s3cr3t"}');
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    }, 30_000);

    it('a new file another process keeps past the wait: refused, named, nothing written', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      let released: Promise<void> = Promise.resolve();
      const err = catchError(() =>
        replaceStateFile(file, '{"n":2,"secret":"s3cr3t"}', NO_COPY, {
          afterCreate: (tmp) => {
            released = holdLockedSync(tmp, RENAME_RETRY_MS + 4_000, 'Read');
          },
        }),
      );
      await released;
      expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
      expect(err.message).toContain(`kept it open for more than ${RENAME_RETRY_MS} ms`);
      expect(err.message).toContain('Nothing secret was written');
      expect(readFileSync(file, 'utf-8')).toBe('{"n":1}');
      // The temporary file could not be removed while the other process held
      // it: what is left of it is EMPTY, never a byte of the secret.
      for (const left of readdirSync(dir).filter((f) => f.endsWith('.tmp'))) {
        expect(statSync(join(dir, left)).size).toBe(0);
      }
    }, 30_000);

    it('is replaced once the other process lets go (bounded retry)', async () => {
      const file = join(dir, 'state.json');
      replaceStateFile(file, '{"n":1}', NO_COPY);
      const lock = await holdLocked(file, 600, 'Read');
      replaceStateFile(file, '{"n":2}', NO_COPY);
      expect(readFileSync(file, 'utf-8')).toBe('{"n":2}');
      await lock.released;
    }, 30_000);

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
      const lock = await holdLocked(file, 600, 'None');
      expect(readStateFile(file, NO_COPY)).toEqual({ n: 1 });
      await lock.released;
    }, 30_000);
  },
);

describe('the Nodal folder can keep its files private: checked before anything starts @cap:installer-et-demarrer/moteur', () => {
  it('a folder that can: nothing is left in it', () => {
    writeFileSync(join(dir, 'config.json'), '{"kept":true}');
    assertFolderKeepsPrivateFiles(dir);
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('a folder that cannot: refused, its files intact, what still works and the remedy said', () => {
    writeFileSync(join(dir, 'config.json'), '{"kept":true}');
    const err = catchError(() =>
      assertFolderKeepsPrivateFiles(dir, {
        restrictToOwner: () => {
          throw new Error('the disk keeps no permissions');
        },
      }),
    );
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(err.path).toBe(dir);
    expect(err.message).toContain(dir);
    expect(err.message).toContain('the disk keeps no permissions');
    expect(err.message).toContain('Nothing was started');
    expect(err.message).toContain('its files are as they were');
    expect(err.message).toContain('nodal-agents down');
    expect(err.message).toContain('NODALAI_HOME');
    expect(err.message).toContain('/mnt/c');
    expect(readdirSync(dir)).toEqual(['config.json']);
    expect(readFileSync(join(dir, 'config.json'), 'utf-8')).toBe('{"kept":true}');
  });
});
