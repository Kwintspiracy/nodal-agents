// state-files.ts — the ONE reader and writer of the files an install cannot
// live without.
//
// WHAT A STATE FILE IS. A file under the Nodal home whose loss locks the
// install out of its own data or makes it lie about what runs:
//
//   - `config.json`: ports, bind, secrets, and the only copy of the embedded
//     database's password;
//   - `secrets.key`: the master key every stored credential is encrypted with;
//   - `pids/processes.json`: what the last `up` started, so `down` stops it.
//
// THE RULE, the same for every one of them, on every operating system:
//
//   1. A file is replaced ATOMICALLY: the new bytes go to a temporary file in
//      the same folder, are flushed to disk, and the temporary file is renamed
//      over the target. A crash at any point leaves the old file or the new
//      one, never half of one.
//   2. The previous version is kept as the LAST GOOD COPY (`<file>.last-good`)
//      for a file that declares one, so a bad change can be undone by hand.
//   3. "Absent" and "unreadable or invalid" are two different answers. Absent
//      may mean a first install. A file that EXISTS but cannot be read or
//      understood is an error that names the file, says what is wrong, says
//      that nothing was changed, and says how to recover. It is never treated
//      as absent, and it is never written over (invariant #4).
//
// WINDOWS. `rename` replaces an existing destination there too (libuv calls
// MoveFileEx with MOVEFILE_REPLACE_EXISTING), and the target is never deleted
// first: deleting it would open a window with no file at all. What Windows
// adds is that another process can hold the target or the temporary file open
// without delete sharing: an antivirus scanning a file that just changed, a
// search indexer, a backup agent. The rename then fails with EPERM, EACCES or
// EBUSY for a few milliseconds. Those three codes are retried for a bounded
// time (`RENAME_RETRY_MS`); past it the write fails loud, the temporary file is
// removed and the target is left as it was.
//
// POSIX. After the rename, the folder itself is flushed, so the new directory
// entry survives a power cut and not only the new bytes.
//
// Not covered here: two programs changing the same file at the same moment.
// Each write is whole, so neither can leave a torn file, but the later of two
// concurrent read-modify-write cycles wins. The CLI and the dashboard write
// `config.json` on a person's action, seconds apart at least.

import {
  closeSync,
  chmodSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { createFileExclusive } from './exclusive-create';
import { nodalHome, nodalHomeEntry } from './nodal-home';

type Env = Readonly<Record<string, string | undefined>>;

const pathFor = (platform: NodeJS.Platform): typeof posix => (platform === 'win32' ? win32 : posix);

// ─── Where they live ─────────────────────────────────────────────────────────

/** `config.json`: `NODALAI_CONFIG_PATH` when set, else under the Nodal home. */
export function nodalConfigPath(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return nodalHomeEntry('config.json', env, userHome, platform);
}

/** `secrets.key`, the master key, under the Nodal home. */
export function masterKeyFilePath(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return pathFor(platform).join(nodalHome(env, userHome, platform), 'secrets.key');
}

/** `pids/processes.json`, what the last start recorded, under the Nodal home. */
export function processesFilePath(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return pathFor(platform).join(nodalHome(env, userHome, platform), 'pids', 'processes.json');
}

/** Where the previous version of `path` is kept. */
export function lastGoodCopyPath(path: string): string {
  return `${path}.last-good`;
}

// ─── What each file is ───────────────────────────────────────────────────────

/** How one kind of state file is read, and what a person is told about it. */
export interface StateFileSpec<T> {
  /** What the file is, in a sentence: "Nodal's configuration". */
  readonly label: string;
  /**
   * Turn the bytes into a value, or throw an Error whose message says what is
   * wrong with them. Called on every read, and on every write BEFORE anything
   * touches the disk: a writer cannot leave a file its own reader refuses.
   */
  readonly parse: (text: string) => T;
  /**
   * What the file is to the install, which decides two things: whether the
   * previous version is kept, and whether an UNUSABLE file may be written over.
   *
   *   - `keeps-last-good`: the only copy of settings a person chose or that
   *     open the data (`config.json`). The previous version is kept as
   *     `<file>.last-good` on every replace; an unusable file is never
   *     written over.
   *   - `single-copy`: created once and never replaced (`secrets.key`). No
   *     last good copy; an unusable file is never written over.
   *   - `derived`: a record of what can be found again by looking
   *     (`pids/processes.json`: which processes run NOW). No last good copy,
   *     since an old one names processes that are gone; and an unusable file
   *     MAY be replaced, by a writer that has looked: what it lost is found
   *     again by the probes, and keeping it would only block the next writer.
   *     The reader still refuses it: whoever reads it is told, and decides.
   */
  readonly kind: 'keeps-last-good' | 'single-copy' | 'derived';
  /** What to do when the file is unusable and no last good copy exists. */
  readonly recovery: string;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export type StateFileErrorCode =
  | 'STATE_FILE_ABSENT'
  | 'STATE_FILE_UNREADABLE'
  | 'STATE_FILE_INVALID'
  | 'STATE_FILE_WRITE_FAILED'
  | 'STATE_FILE_LAST_GOOD_STALE'
  | 'STATE_FILE_NOT_PRIVATE'
  | 'STATE_FILE_EXISTS'
  | 'STATE_FILE_BUSY';

/**
 * A state file that cannot be used, or could not be written. The message names
 * the file, says what is wrong, says what was (not) changed, and how to recover.
 */
export class StateFileError extends Error {
  readonly code: StateFileErrorCode;
  readonly path: string;
  constructor(code: StateFileErrorCode, path: string, message: string) {
    super(message);
    this.name = 'StateFileError';
    this.code = code;
    this.path = path;
  }
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fileExists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch (err) {
    return errnoOf(err) !== 'ENOENT';
  }
}

/** How to get back to a working file, for the messages below. */
function recoveryAdvice(path: string, spec: StateFileSpec<unknown>): string {
  if (spec.kind === 'keeps-last-good' && fileExists(lastGoodCopyPath(path))) {
    return (
      `The version before the last change is kept at ${lastGoodCopyPath(path)}. ` +
      `Check it, then copy it over ${path} and run the command again.`
    );
  }
  return spec.recovery;
}

function unusableError(
  code: 'STATE_FILE_UNREADABLE' | 'STATE_FILE_INVALID',
  path: string,
  spec: StateFileSpec<unknown>,
  reason: string,
): StateFileError {
  const what = code === 'STATE_FILE_UNREADABLE' ? 'cannot be read' : 'is not valid';
  return new StateFileError(
    code,
    path,
    `${spec.label} at ${path} exists but ${what}: ${reason}\n` +
      `Nothing was changed: the file was left exactly as it is, and nothing was written over it.\n` +
      recoveryAdvice(path, spec),
  );
}

/** How long a read or rename refused by a transient lock (Windows) is retried. */
export const RENAME_RETRY_MS = 3_000;

/** The codes Windows answers while another process holds the file open. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ─── Read ────────────────────────────────────────────────────────────────────

/**
 * The bytes of `path`, or null when there is no file there. Any other failure
 * (permission, a folder in its place, a lock) is an error, never "absent".
 */
function readBytes(path: string, spec: StateFileSpec<unknown>): string | null {
  const deadline = Date.now() + RENAME_RETRY_MS;
  let wait = 10;
  for (;;) {
    try {
      return readFileSync(path, 'utf-8');
    } catch (err) {
      const code = errnoOf(err);
      if (code === 'ENOENT') return null;
      // EBUSY: another process holds the file with no read sharing (Windows,
      // a scanner); it lets go within milliseconds, so the read is retried.
      if (code === 'EBUSY' && Date.now() < deadline) {
        sleepSync(Math.min(wait, Math.max(1, deadline - Date.now())));
        wait = Math.min(wait * 2, 250);
        continue;
      }
      throw unusableError('STATE_FILE_UNREADABLE', path, spec, reasonOf(err));
    }
  }
}

/**
 * Read a state file. Null means ABSENT, and only that. A file that exists but
 * cannot be read or parsed throws `StateFileError`.
 */
export function readStateFile<T>(path: string, spec: StateFileSpec<T>): T | null {
  const text = readBytes(path, spec);
  if (text === null) return null;
  try {
    return spec.parse(text);
  } catch (err) {
    throw unusableError('STATE_FILE_INVALID', path, spec, reasonOf(err));
  }
}

// ─── Write ───────────────────────────────────────────────────────────────────

/**
 * Points where a test can stop the writer (a child process killed there
 * proves what a crash at that instant leaves on disk). Never set in product
 * code.
 */
export interface StateFileWriteSeams {
  /** The temporary file exists, EMPTY, and is not yet restricted to its owner. */
  readonly afterCreate?: (tempPath: string) => void;
  /** The temporary file is restricted to its owner and still empty. */
  readonly beforeFirstByte?: (tempPath: string) => void;
  /** Stands in for the owner-only restriction (a test makes it fail). */
  readonly restrictToOwner?: (path: string) => void;
  /** After the temporary file is written and flushed, before the rename. */
  readonly beforeRename?: (tempPath: string) => void;
  /** After the target was replaced, before its last good copy is. */
  readonly beforeLastGood?: () => void;
}

// ─── Owner only ──────────────────────────────────────────────────────────────
//
// Every file this module writes (the target, its temporary file, its last
// good copy) is PRIVATE TO ITS OWNER BEFORE ITS FIRST BYTE: `config.json`
// holds the database password and the install's secrets, `secrets.key` the
// master key. The order, for every file:
//
//   1. created EMPTY and exclusively (`wx`; mode 0600 on POSIX);
//   2. restricted to its owner, and the restriction CHECKED: a failure is an
//      error (`STATE_FILE_NOT_PRIVATE`), never a file left as its folder made
//      it. POSIX: the mode and the owner are read back from the file. Windows:
//      the mode is ignored and a new file inherits its folder's ACL, so the
//      inherited entries are removed and Full control is granted to the
//      current user's SID alone (`icacls`), whose exit code is checked;
//   3. reopened for writing, and on Windows ALONE (share mode none,
//      `UV_FS_O_EXLOCK`): a handle somebody opened on the empty file before
//      step 2 keeps the access it had, and this open fails while it exists.
//      The reopened file must be the one created at step 1 (same volume and
//      index): a file swapped in under its name is refused;
//   4. written, flushed, closed.
//
// A disk that cannot keep per-user permissions (FAT, exFAT, a share that does
// not keep them) therefore cannot hold these files, and the error says so: it
// cannot hold the Nodal folder anyway, whose files are created by hard links
// (`createStateFile`, `exclusive-create.ts`), which those disks do not have.

/**
 * The system the files are on, read once when this module loads. A caller
 * that pretends to be another platform (a test exercising the Linux branch
 * of a process table) does not change the disk: the restriction and the
 * exclusive reopen follow the real one.
 */
const HOST_IS_WINDOWS = process.platform === 'win32';

/** libuv's share-mode-none flag (`UV_FS_O_EXLOCK`), Windows only. */
const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;

function systemTool(name: string): string {
  return win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

let currentUserSid: string | null = null;

/** The SID of the user this process runs as (Windows), asked once. */
function windowsUserSid(): string {
  if (currentUserSid !== null) return currentUserSid;
  const out = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf-8',
    windowsHide: true,
  });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim())?.[1];
  if (sid === undefined) throw new Error(`whoami did not give this user's SID (${out.trim()})`);
  currentUserSid = sid;
  return sid;
}

/**
 * Make `path` readable and writable by its owner only. `assertOwnerOnly`
 * checks the result, whatever did the restriction.
 *
 * Windows: a new file carries what its folder hands down (inherited entries)
 * or, in a folder that hands down nothing, the account's default entries
 * (itself, Administrators, SYSTEM) as its OWN entries. `/reset` drops its own
 * entries, `/inheritance:r` the inherited ones, `/grant:r` leaves the owner.
 */
function restrictToOwner(path: string): void {
  if (HOST_IS_WINDOWS) {
    const icacls = systemTool('icacls.exe');
    execFileSync(icacls, [path, '/reset'], { stdio: 'pipe', windowsHide: true });
    execFileSync(icacls, [path, '/inheritance:r', '/grant:r', `*${windowsUserSid()}:F`], {
      stdio: 'pipe',
      windowsHide: true,
    });
    return;
  }
  chmodSync(path, 0o600);
}

/** The DACL of `path` in SDDL (`D:P(A;;FA;;;S-1-…)`), as `icacls /save` gives it. */
function windowsDacl(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-acl-'));
  try {
    const saved = join(dir, 'acl');
    execFileSync(systemTool('icacls.exe'), [path, '/save', saved], {
      stdio: 'pipe',
      windowsHide: true,
    });
    // UTF-16: the file name on one line, its security descriptor on the next.
    const sddl =
      readFileSync(saved, 'utf16le')
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)[1] ?? '';
    return sddl.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Check that `path` is readable and writable by its owner only. Throws when it
 * is not: the caller writes nothing secret then.
 */
/**
 * The names SDDL can give the account `sid`: the SID itself and, for the
 * well-known accounts a process can run as, the alias SDDL writes instead
 * ("SID strings", Microsoft's SDDL reference): LocalSystem, LocalService,
 * NetworkService, and a machine's built-in Administrator (RID 500) or Guest
 * (RID 501). A CI runner, or a server, can run Nodal as one of those.
 */
function sddlNamesOf(sid: string): string[] {
  const names = [sid];
  const wellKnown: Record<string, string> = {
    'S-1-5-18': 'SY',
    'S-1-5-19': 'LS',
    'S-1-5-20': 'NS',
  };
  const alias = wellKnown[sid];
  if (alias !== undefined) names.push(alias);
  if (/^S-1-5-21-\d+-\d+-\d+-500$/.test(sid)) names.push('LA');
  if (/^S-1-5-21-\d+-\d+-\d+-501$/.test(sid)) names.push('LG');
  return names;
}

/**
 * Whether `dacl` (SDDL, as `icacls /save` writes it) gives the account `sid`
 * full control and nobody anything: protected from inheritance, one entry.
 */
export function isOwnerOnlyDacl(dacl: string, sid: string): boolean {
  const flags = /^D:([A-Z]*)/.exec(dacl)?.[1] ?? '';
  const entries = [...dacl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]);
  if (!flags.includes('P') || entries.length !== 1) return false;
  const owner = /^A;;(?:FA|0x1f01ff);;;([^;]+)$/.exec(entries[0] ?? '')?.[1];
  return owner !== undefined && sddlNamesOf(sid).includes(owner);
}

function assertOwnerOnly(path: string): void {
  if (HOST_IS_WINDOWS) {
    const dacl = windowsDacl(path);
    if (!isOwnerOnlyDacl(dacl, windowsUserSid())) {
      throw new Error(
        `its access list is not its owner's alone (${dacl || 'unreadable'}): ` +
          'the disk does not keep per-user permissions, or they could not be set',
      );
    }
    return;
  }
  const st = statSync(path);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `the file system kept mode ${(st.mode & 0o777).toString(8)}: it does not apply per-user permissions`,
    );
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`it belongs to user ${st.uid}, not to the user running Nodal (${uid})`);
  }
}

/** Where the Nodal folder can live, and what to do when it cannot. */
const PRIVATE_DISK_ADVICE =
  'The Nodal folder must be on a disk that keeps per-user permissions (NTFS on Windows; ' +
  'ext4, APFS and the like elsewhere). FAT and exFAT drives, network shares that do not ' +
  'keep permissions, and a Windows drive seen from WSL (/mnt/c) without the `metadata` ' +
  'mount option cannot hold it. Move the folder to such a disk and point NODALAI_HOME at ' +
  'it; under WSL, keep it in the Linux file system (the default, ~/.nodalai).';

/** The reason inside a refusal of `writeNewFile`, for a caller that words its own. */
const NOT_PRIVATE_REASON = Symbol('notPrivateReason');

function notPrivate(target: string, err: unknown): StateFileError {
  return Object.assign(
    new StateFileError(
      'STATE_FILE_NOT_PRIVATE',
      target,
      `Could not make the new version of ${target} private to its owner: ${reasonOf(err)}\n` +
        'Nothing secret was written, and the file on disk is the one that was there before.\n' +
        PRIVATE_DISK_ADVICE,
    ),
    { [NOT_PRIVATE_REASON]: reasonOf(err) },
  );
}

/**
 * Whether the folder `dir` can hold state files: an empty file is created
 * there the way every state file is (exclusive, private to its owner,
 * checked, opened alone), then removed. `up` asks this before it opens the
 * folder or starts anything, so that a disk that cannot (see
 * PRIVATE_DISK_ADVICE) stops it there, never halfway with a database running.
 * Nothing in the folder is changed either way.
 */
export function assertFolderKeepsPrivateFiles(dir: string, seams: StateFileWriteSeams = {}): void {
  const probe = join(dir, `.private-check-${randomBytes(6).toString('hex')}.tmp`);
  try {
    closeSync(writeNewFile(probe, '', probe, seams));
  } catch (err) {
    const reason =
      err instanceof StateFileError && NOT_PRIVATE_REASON in err
        ? String(err[NOT_PRIVATE_REASON])
        : reasonOf(err);
    throw new StateFileError(
      err instanceof StateFileError ? 'STATE_FILE_NOT_PRIVATE' : 'STATE_FILE_WRITE_FAILED',
      dir,
      `The Nodal folder at ${dir} cannot keep its files private to their owner: ${reason}.\n` +
        'Nothing was started, and nothing in the folder was changed: its files are as they ' +
        'were. Commands that only read still work (`nodal-agents down`, `nodal-agents logs`).\n' +
        PRIVATE_DISK_ADVICE,
    );
  } finally {
    try {
      unlinkSync(probe);
    } catch {
      /* never created, or already gone */
    }
  }
}

/**
 * Open the restricted, empty file for its first byte.
 *
 * Windows: ALONE (share mode none). A handle opened on the file before it was
 * restricted keeps the access it was opened with; this open fails while one
 * exists. An antivirus or the indexer opens every new file for a moment, so a
 * held file is tried again for `RENAME_RETRY_MS`, then refused, named.
 *
 * POSIX: the flag does not exist (libuv ignores it there) and is not needed.
 * The file was created by `open(O_CREAT | O_EXCL, 0600)`: from its first
 * instant, only its owner (and root) could open it, so no other account can
 * hold a handle on it. The mode read back by `assertOwnerOnly` is the proof.
 */
function openForFirstByte(path: string): number {
  if (!HOST_IS_WINDOWS) return openSync(path, constants.O_WRONLY);
  const deadline = Date.now() + RENAME_RETRY_MS;
  let wait = 10;
  for (;;) {
    try {
      return openSync(path, constants.O_WRONLY | WINDOWS_EXCLUSIVE_OPEN);
    } catch (err) {
      // EBUSY: a handle is open on it. A scanner looking at a file that was
      // just created lets go within milliseconds; a handle still there past
      // the budget is somebody keeping it, and the write stops.
      if (errnoOf(err) !== 'EBUSY') throw err;
      if (Date.now() >= deadline) {
        throw new Error(
          `another program kept it open for more than ${RENAME_RETRY_MS} ms (EBUSY), ` +
            'so it could not be opened alone for its first byte',
        );
      }
      sleepSync(Math.min(wait, Math.max(1, deadline - Date.now())));
      wait = Math.min(wait * 2, 250);
    }
  }
}

/**
 * Write `data` to a NEW file at `path` (exclusive), private to its owner
 * before its first byte (see "Owner only" above), flushed. Returns its handle,
 * OPEN: the caller closes it (`createFileExclusive` keeps it across its
 * identity check). `target` is the file this one becomes, named in the errors.
 */
function writeNewFile(
  path: string,
  data: string | Uint8Array,
  target: string,
  seams: StateFileWriteSeams = {},
): number {
  const created = openSync(path, 'wx', 0o600);
  let dev: bigint;
  let ino: bigint;
  try {
    ({ dev, ino } = fstatSync(created, { bigint: true }));
  } finally {
    closeSync(created);
  }
  seams.afterCreate?.(path);
  let fd: number;
  try {
    (seams.restrictToOwner ?? restrictToOwner)(path);
    assertOwnerOnly(path);
    seams.beforeFirstByte?.(path);
    fd = openForFirstByte(path);
  } catch (err) {
    throw notPrivate(target, err);
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (st.dev !== dev || st.ino !== ino) {
      throw notPrivate(
        target,
        new Error('another file was put in its place before its first byte'),
      );
    }
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function tempPathFor(path: string): string {
  return `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* a temporary file that cannot be removed is not worth a second failure */
  }
}

function renameWithRetry(from: string, to: string): void {
  const deadline = Date.now() + RENAME_RETRY_MS;
  let wait = 10;
  for (;;) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = errnoOf(err);
      if (!code || !TRANSIENT_RENAME_CODES.has(code) || Date.now() >= deadline) throw err;
      sleepSync(Math.min(wait, Math.max(1, deadline - Date.now())));
      wait = Math.min(wait * 2, 250);
    }
  }
}

/**
 * The codes a folder sync answers where the platform or the file system cannot
 * sync a folder at all (Windows refuses to open one for it; some file systems
 * do not support it). The rename itself is done and the file is whole.
 */
const NO_FOLDER_SYNC = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EACCES']);

/**
 * Flush the folder of `path` so the renamed entry survives a power cut. Runs
 * AFTER the rename: its failure cannot mean "nothing was changed", and the
 * error says so.
 */
function syncFolderOf(path: string): void {
  if (process.platform === 'win32') return; // a folder cannot be opened for sync there
  let fd: number | null = null;
  try {
    fd = openSync(dirname(path), 'r');
    fsyncSync(fd);
  } catch (err) {
    if (NO_FOLDER_SYNC.has(errnoOf(err) ?? '')) return;
    throw new StateFileError(
      'STATE_FILE_WRITE_FAILED',
      path,
      `${path} was saved, but its folder could not be flushed to disk: ${reasonOf(err)}\n` +
        'A power cut before the system writes it could still undo the change.',
    );
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Temporary file in the same folder, flushed, then renamed over `path`. */
function replaceAtomically(path: string, data: string, seams: StateFileWriteSeams): void {
  const tmp = tempPathFor(path);
  try {
    closeSync(writeNewFile(tmp, data, path, seams));
    seams.beforeRename?.(tmp);
    renameWithRetry(tmp, path);
  } catch (err) {
    removeQuietly(tmp);
    throw err;
  }
}

function writeFailed(path: string, err: unknown): StateFileError {
  return new StateFileError(
    'STATE_FILE_WRITE_FAILED',
    path,
    `Could not save ${path}: ${reasonOf(err)}\n` +
      `Nothing was changed: the file on disk is the one that was there before.`,
  );
}

function lastGoodStale(path: string, err: unknown): StateFileError {
  return new StateFileError(
    'STATE_FILE_LAST_GOOD_STALE',
    path,
    `${path} was saved, but its last good copy ${lastGoodCopyPath(path)} could not be ` +
      `updated: ${reasonOf(err)}\n` +
      'That copy still holds an OLDER version, not the one just replaced: check it before ' +
      'using it to recover.',
  );
}

/**
 * Replace a state file with `text`, atomically.
 *
 * `text` is parsed with the file's own reader first: a value its reader would
 * refuse is never written. When the file already exists it must itself be
 * readable and valid; an unusable file is NEVER written over, the error says
 * so, unless the spec declares the file `derived` (see `StateFileSpec.kind`).
 *
 * THE ORDER, when the spec keeps a last good copy: the target first, then the
 * copy. A failure on the target therefore changes nothing, the copy included,
 * and the error says "nothing was changed", which is true. A failure on the
 * copy comes after the target was saved: the error says the file WAS saved and
 * that the copy is older than the version just replaced
 * (`STATE_FILE_LAST_GOOD_STALE`). Whatever happens, the target is a whole,
 * valid version, and the copy is the version before it or an older one, never
 * a newer one. When the writers of a file are serialised (the config's are, by
 * `updateNodalConfigFile`), the copy is exactly the version that preceded the
 * current one, unless a failure was reported.
 */
export function replaceStateFile<T>(
  path: string,
  text: string,
  spec: StateFileSpec<T>,
  seams: StateFileWriteSeams = {},
): void {
  try {
    spec.parse(text);
  } catch (err) {
    throw new StateFileError(
      'STATE_FILE_INVALID',
      path,
      `Refused to save ${spec.label} at ${path}: the new content is not valid (${reasonOf(err)}).\n` +
        `Nothing was changed: the file on disk is the one that was there before.`,
    );
  }
  let current: string | null;
  try {
    current = readBytes(path, spec);
    if (current !== null) {
      try {
        spec.parse(current);
      } catch (err) {
        throw unusableError('STATE_FILE_INVALID', path, spec, reasonOf(err));
      }
    }
  } catch (err) {
    // Only a DERIVED file may be written over when unusable (see `kind`).
    if (spec.kind !== 'derived' || !(err instanceof StateFileError)) throw err;
    current = null;
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    replaceAtomically(path, text, seams);
  } catch (err) {
    if (err instanceof StateFileError) throw err;
    throw writeFailed(path, err);
  }
  let copyFailure: { readonly err: unknown } | null = null;
  if (current !== null && spec.kind === 'keeps-last-good') {
    try {
      seams.beforeLastGood?.();
      replaceAtomically(lastGoodCopyPath(path), current, {});
    } catch (err) {
      copyFailure = { err };
    }
  }
  syncFolderOf(path);
  if (copyFailure !== null) throw lastGoodStale(path, copyFailure.err);
}

/**
 * Create a state file that must not exist yet, atomically and exclusively: the
 * content is written and flushed under a temporary name, then linked to
 * `path`, which fails if anything is already there. Two processes creating the
 * same file at once cannot both succeed, and a crash never leaves a partial
 * file at `path`. Throws `StateFileError` `STATE_FILE_EXISTS` when the file
 * exists (its content untouched).
 *
 * A file system without hard links (FAT, some network shares) fails the call
 * with the error of `link()`: no fallback onto a non-exclusive write
 * (invariant #4). The creation itself is `createFileExclusive`
 * (exclusive-create.ts), the only one in the repo.
 */
export function createStateFile<T>(
  path: string,
  text: string,
  spec: StateFileSpec<T>,
  seams: StateFileWriteSeams = {},
): void {
  try {
    spec.parse(text);
  } catch (err) {
    throw new StateFileError(
      'STATE_FILE_INVALID',
      path,
      `Refused to create ${spec.label} at ${path}: the content is not valid (${reasonOf(err)}).`,
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  try {
    // The one exclusive creation of the repo (exclusive-create.ts): the link,
    // the identity check after it, the removal of the staged name. What is
    // proper to a state file is how the staged file is written.
    createFileExclusive(path, text, (staged, data) => writeNewFile(staged, data, path, seams));
  } catch (err) {
    if (err instanceof StateFileError) throw err;
    if (errnoOf(err) === 'EEXIST') {
      throw new StateFileError(
        'STATE_FILE_EXISTS',
        path,
        `${spec.label} at ${path} already exists. Nothing was written over it.`,
      );
    }
    throw writeFailed(path, err);
  }
  syncFolderOf(path);
}
