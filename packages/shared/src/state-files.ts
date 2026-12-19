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
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, posix, win32 } from 'node:path';
import {
  PRIVATE_FOLDER_ADVICE,
  PrivateFolderError,
  assertPrivateFolder,
  makeFolderPrivate,
  protectNewSecretFile,
} from './private-folder';
import { createFileExclusive } from './exclusive-create';
import { RENAME_RETRY_MS, renameWithRetry } from './rename-with-retry';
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
  /**
   * Whether the file carries a secret (`config.json`, `secrets.key`). Such a
   * file, its temporary file and its last good copy are written only into a
   * folder private to the account running Nodal (see "Private" below); a
   * folder Nodal creates for one is created private. The others (the record of
   * the processes) are written wherever they live, with no permission work.
   */
  readonly carriesSecret: boolean;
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
  | 'STATE_FILE_TOOL_TIMEOUT'
  | 'STATE_FILE_TOOL_FAILED'
  | 'STATE_FILE_EXISTS';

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
export { RENAME_RETRY_MS };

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
  /** After the temporary file is written and flushed, before the rename. */
  readonly beforeRename?: (tempPath: string) => void;
  /** After the target was replaced, before its last good copy is. */
  readonly beforeLastGood?: () => void;
}

// ─── Private ─────────────────────────────────────────────────────────────────
//
// A file that carries a secret (`config.json`: the database password and the
// install's secrets; `secrets.key`: the master key) is written only into a
// folder PRIVATE to the account running Nodal (private-folder.ts, where the
// one definition lives): POSIX, the folder in 0700 and owned by that account;
// Windows, nobody but that account, SYSTEM and Administrators may change it,
// nothing it inherits lets another account in, the account's full control is
// handed down to what it holds, and an owner among the three. A folder may
// still carry a read entry someone set on it for another account, which Nodal
// leaves: so the FILE carries its own list too. On POSIX it is created with
// mode 0600 (`open(O_CREAT | O_EXCL, 0600)`); on Windows it is created held
// with share mode 0 and given its own list (the account, SYSTEM,
// Administrators, nothing inherited) before its first byte (`writeNewFile`).
//
// WHEN IT IS DECIDED. What starts Nodal (`up`, the runner, the dashboard)
// opens the Nodal folder first (nodal-instances.ts, `openNodalHome`): the
// folder and the secret files already in it (`secretStateFiles`) are made
// private there, or Nodal does not start. The check below is the last guard,
// before the first byte of every such file: a folder Nodal creates for one is
// created private; an existing folder that is not is refused
// (`STATE_FILE_NOT_PRIVATE`), nothing written, with the way out. It reads a
// folder once per process (`assertPrivateFolder`, private-folder.ts), and only
// that folder, not the ones above it.
//
// A system tool that does not answer within its bound is its own error
// (`STATE_FILE_TOOL_TIMEOUT`), and so is one that fails
// (`STATE_FILE_TOOL_FAILED`): Nodal could not check, which says nothing of the
// folder.

/**
 * The state files that carry a secret, where they live: the one list of them.
 * Nodal makes their folder private at its start (nodal-instances.ts), and the
 * Windows sandbox checks that a confined command cannot read any of them
 * (packages/sandbox, `nodalSecretFiles`).
 */
export function secretStateFiles(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const config = nodalConfigPath(env, userHome, platform);
  return [config, lastGoodCopyPath(config), masterKeyFilePath(env, userHome, platform)];
}

/**
 * What to do about entries set on a folder that let other accounts do more
 * than read it (`PRIVATE_FOLDER_EXPLICIT_ENTRIES`). Someone set them: Nodal
 * does not undo them, the person does, or chooses another folder. Composed
 * here, where the variables that move the files are known; private-folder.ts
 * says the facts only.
 */
export const PRIVATE_FOLDER_ENTRIES_ADVICE =
  'Nodal does not remove entries someone set on a folder. Remove the entries of the accounts ' +
  "named above in the folder's Properties, Security tab, or use another folder (NODALAI_HOME " +
  'for the Nodal folder, NODALAI_CONFIG_PATH for a config kept elsewhere). The root of a ' +
  'drive carries such entries for every account: use a folder inside it.';

/** The refusal of a secret write: its folder is not private, or could not be checked. */
function notPrivate(target: string, err: PrivateFolderError): StateFileError {
  if (err.code !== 'PRIVATE_FOLDER_NOT_PRIVATE' && err.code !== 'PRIVATE_FOLDER_EXPLICIT_ENTRIES') {
    const late = err.code === 'PRIVATE_FOLDER_TOOL_TIMEOUT';
    return new StateFileError(
      late ? 'STATE_FILE_TOOL_TIMEOUT' : 'STATE_FILE_TOOL_FAILED',
      target,
      (err.phase === 'setting'
        ? `Could not finish making the folder of ${target} private: ${err.reason}.\n`
        : `Could not check that the folder of ${target} is private: ${err.reason}.\n`) +
        'Nothing secret was written, and the file on disk is the one that was there before. ' +
        (late
          ? 'Try again; if the machine is busy, once it is not.'
          : 'If it happens again, check that the tool named above starts and answers in a terminal.'),
    );
  }
  if (err.phase === 'setting') {
    // A new file's own list, set and read again (`protectNewSecretFile`): the
    // folder was found private, the file is what is not.
    return new StateFileError(
      'STATE_FILE_NOT_PRIVATE',
      target,
      `Refused to write ${target}: it carries a secret, and the new file that would hold it ` +
        `did not take permissions of its own (${err.reason}).\n` +
        'Nothing secret was written, and the file on disk is the one that was there before.\n' +
        PRIVATE_FOLDER_ADVICE,
    );
  }
  return new StateFileError(
    'STATE_FILE_NOT_PRIVATE',
    target,
    `Refused to write ${target}: it carries a secret, and its folder ${err.folder} is not ` +
      `private to the account running Nodal (${err.reason}).\n` +
      'Nothing secret was written, and the file on disk is the one that was there before.\n' +
      (err.code === 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
        ? PRIVATE_FOLDER_ENTRIES_ADVICE
        : PRIVATE_FOLDER_ADVICE),
  );
}

/**
 * Make sure the folder of `path` may receive a secret: created private when it
 * does not exist, checked when it does. Throws `StateFileError`.
 */
function assertFolderTakesSecret(path: string, target: string): void {
  const dir = dirname(path);
  try {
    // A folder created here, for this file: what it inherited for an instant
    // before its permissions were set is not worth a word, so the change is not said.
    if (existsSync(dir)) assertPrivateFolder(dir);
    else makeFolderPrivate(dir);
  } catch (err) {
    if (err instanceof PrivateFolderError) throw notPrivate(target, err);
    throw err;
  }
}

/**
 * libuv's `UV_FS_O_EXLOCK` on Windows: the file is opened with share mode 0,
 * so that nobody else can open it while this handle is held (libuv's
 * documentation of `uv_fs_open`; Node passes the flag through but does not
 * publish it in `fs.constants`). Proved by its own test, on Windows: a second
 * opening of a file held this way fails with EBUSY (state-files.test.ts).
 * Never passed to another system, where the number means something else.
 */
const WINDOWS_SHARE_NONE = 0x10000000;

const NEW_FILE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;

/**
 * Write `data` to a NEW file at `path` (exclusive), flushed. Returns its
 * handle, OPEN: the caller closes it (`createFileExclusive` keeps it across
 * its identity check). `target` is the file this one becomes, named in the
 * errors; `secret` says whether it carries one (see "Private" above).
 *
 * A secret file on Windows, in this order: created and held with share mode 0;
 * its own list set and read again (`protectNewSecretFile`); then its bytes,
 * flushed; then closed, and opened again for reading, so that what the caller
 * does next (a rename, a hard link) never meets a handle held exclusively. The
 * name cannot be replaced in between: nobody else may change the folder
 * (private-folder.ts). A failure before the bytes leaves an empty file, which
 * the caller removes: nothing secret was written.
 */
function writeNewFile(
  path: string,
  data: string | Uint8Array,
  target: string,
  secret: boolean,
): number {
  if (secret) assertFolderTakesSecret(path, target);
  const held = secret && process.platform === 'win32';
  let fd = openSync(path, NEW_FILE | (held ? WINDOWS_SHARE_NONE : 0), 0o600);
  try {
    if (held) protectNewFile(path, target);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    if (held) {
      const written = fd;
      fd = -1;
      closeSync(written);
      fd = openSync(path, 'r');
    }
    return fd;
  } catch (err) {
    if (fd !== -1) closeSync(fd);
    throw err;
  }
}

/** `protectNewSecretFile`, its refusal said as a state file's. */
function protectNewFile(path: string, target: string): void {
  try {
    protectNewSecretFile(path);
  } catch (err) {
    if (err instanceof PrivateFolderError) throw notPrivate(target, err);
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
function replaceAtomically(
  path: string,
  data: string,
  secret: boolean,
  seams: StateFileWriteSeams,
): void {
  const tmp = tempPathFor(path);
  try {
    closeSync(writeNewFile(tmp, data, path, secret));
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
 * a newer one. The writers of a file are NOT serialised across processes (see
 * the head of this file): when two write at once, the copy is the version one
 * of them read, which may not be the one just before the current file.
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
    if (!spec.carriesSecret) mkdirSync(dirname(path), { recursive: true });
    replaceAtomically(path, text, spec.carriesSecret, seams);
  } catch (err) {
    if (err instanceof StateFileError) throw err;
    throw writeFailed(path, err);
  }
  let copyFailure: { readonly err: unknown } | null = null;
  if (current !== null && spec.kind === 'keeps-last-good') {
    try {
      seams.beforeLastGood?.();
      replaceAtomically(lastGoodCopyPath(path), current, spec.carriesSecret, {});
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
export function createStateFile<T>(path: string, text: string, spec: StateFileSpec<T>): void {
  try {
    spec.parse(text);
  } catch (err) {
    throw new StateFileError(
      'STATE_FILE_INVALID',
      path,
      `Refused to create ${spec.label} at ${path}: the content is not valid (${reasonOf(err)}).`,
    );
  }
  if (!spec.carriesSecret) mkdirSync(dirname(path), { recursive: true });
  try {
    // The one exclusive creation of the repo (exclusive-create.ts): the link,
    // the identity check after it, the removal of the staged name. What is
    // proper to a state file is how the staged file is written.
    createFileExclusive(path, text, (staged, data) =>
      writeNewFile(staged, data, path, spec.carriesSecret),
    );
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
