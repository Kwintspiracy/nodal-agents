// AES-256-GCM encryption with a filesystem-stored master key.
// Storage format: enc:v1:{iv_b64}:{tag_b64}:{ct_b64}
// The master key lives at <Nodal home>/secrets.key — NODALAI_HOME, or ~/.nodalai
// (packages/shared/src/nodal-home.ts). It is private to its owner before its
// first byte, on every OS (`@nodal-agents/shared/state-files`, "Owner only").

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { openNodalHome } from '@nodal-agents/shared/nodal-instances';
import {
  StateFileError,
  createStateFile,
  masterKeyFilePath,
  readStateFile,
  type StateFileSpec,
} from '@nodal-agents/shared/state-files';

const VERSION = 'v1';
const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;

let cachedMasterKey: Buffer | null = null;

export function masterKeyPath(): string {
  return masterKeyFilePath();
}

/**
 * The master key file, as `state-files.ts` reads and creates it. It is created
 * once and never replaced (a new key cannot read what the old one encrypted),
 * so it keeps no last good copy: the recovery is the original file.
 */
export const MASTER_KEY_FILE: StateFileSpec<Buffer> = {
  label: 'The master key file',
  parse: (text) => {
    const buf = Buffer.from(text.trim(), 'base64');
    if (buf.length !== KEY_BYTES) {
      throw new Error(`malformed (expected ${KEY_BYTES} bytes of base64, got ${buf.length})`);
    }
    return buf;
  },
  kind: 'single-copy',
  carriesSecret: true,
  recovery:
    'Every stored credential is encrypted with this key. Put back the original secrets.key, ' +
    'from this machine or from the backup it came from. Do not delete it: a new key cannot ' +
    'read what this one encrypted.',
};

/**
 * True when the master key file does not exist on disk yet.
 * Used by callers (I-6) to distinguish "first boot, safe to mint a new key"
 * from "key file lost/moved, but encrypted data already depends on it" —
 * a distinction this module itself can't make since it has no DB access.
 * A file that exists but cannot be read throws: it is not "missing".
 */
export function masterKeyFileMissing(path: string = masterKeyPath()): boolean {
  return readMasterKeyFile(path) === null;
}

/**
 * The key in the file at `path`, or null when there is no file. Never cached,
 * never created. Throws `StateFileError` when the file exists but is unusable.
 */
export function readMasterKeyFile(path: string = masterKeyPath()): Buffer | null {
  return readStateFile(path, MASTER_KEY_FILE);
}

/** The error for a key file that is not there: nothing was created in its place. */
export function masterKeyAbsentError(path: string): MasterKeyError {
  return new MasterKeyError(
    'MASTER_KEY_ABSENT',
    `The master key file ${path} does not exist. Nothing was encrypted or decrypted, and no ` +
      'key was created: Nodal creates it only when it starts (`nodal-agents up`), after ' +
      'checking that the database holds no secret encrypted with another key.',
  );
}

/**
 * The master key in the file at `path`. Cached after the first read. Never
 * creates it: a key comes into existence only where the database has been
 * looked at (`assertMasterKeyRestorable`, packages/db), since a key minted
 * beside a database that already holds secrets would make them unreadable.
 * Throws `MasterKeyError` `MASTER_KEY_ABSENT` when there is no file, and
 * `StateFileError` when the file is there but unusable.
 */
export function loadMasterKey(path: string = masterKeyPath()): Buffer {
  if (cachedMasterKey) return cachedMasterKey;
  const key = readMasterKeyFile(path);
  if (key === null) throw masterKeyAbsentError(path);
  cachedMasterKey = key;
  return key;
}

/**
 * Create the master key file at `path` and return the key in it. Never
 * cached. When another process created the file first, returns THEIR key,
 * read back from the file.
 */
export function createMasterKeyFile(path: string = masterKeyPath()): Buffer {
  // The key of an instance comes into existence here: the instance is declared
  // in the registry first (openNodalHome), so the sandbox of every other
  // instance refuses this file from its first byte. A key written at another
  // path (an explicit path, as tests do) belongs to no instance.
  if (path === masterKeyPath()) openNodalHome();
  const buf = randomBytes(KEY_BYTES);
  try {
    createStateFile(path, buf.toString('base64'), MASTER_KEY_FILE);
    return buf;
  } catch (err) {
    if (err instanceof StateFileError && err.code === 'STATE_FILE_EXISTS') {
      const theirs = readMasterKeyFile(path);
      if (theirs) return theirs;
    }
    throw err;
  }
}

export type MasterKeyErrorCode = 'MASTER_KEY_ABSENT' | 'MASTER_KEY_NOT_CHECKED';

export class MasterKeyError extends Error {
  readonly code: MasterKeyErrorCode;
  constructor(code: MasterKeyErrorCode, message: string) {
    super(message);
    this.name = 'MasterKeyError';
    this.code = code;
  }
}

/**
 * The keys a check against the database accepted in this process, by file.
 * Kept on `globalThis`, not in this module: a bundler can load this module more
 * than once in one process (the dashboard's start hook and its server actions
 * are built apart; a reload during development evaluates it again), and the
 * check belongs to the process. A module-level map would leave the copy that
 * saves a secret without the check the other copy made.
 */
const checkedMasterKeys: Map<string, Buffer> = ((): Map<string, Buffer> => {
  const slot = Symbol.for('nodal-agents.secrets.checked-master-keys');
  const g = globalThis as unknown as Record<symbol, Map<string, Buffer> | undefined>;
  return (g[slot] ??= new Map<string, Buffer>());
})();

/**
 * Record that `key`, the one in the file at `path`, was checked against the
 * database of this process and may encrypt (packages/db, master-key-guard.ts: the runner at start, and every
 * other program before it writes a secret).
 */
export function acceptMasterKeyForEncryption(key: Buffer, path: string = masterKeyPath()): void {
  checkedMasterKeys.set(path, Buffer.from(key));
}

/** The key on disk, if it is the one a check accepted; else a coded error. */
function keyForEncryption(): Buffer {
  const key = loadMasterKey();
  const checked = checkedMasterKeys.get(masterKeyPath());
  if (checked === undefined || !checked.equals(key)) {
    throw new MasterKeyError(
      'MASTER_KEY_NOT_CHECKED',
      `The master key file ${masterKeyPath()} has not been checked against the database by ` +
        'this program, so nothing is encrypted with it. Nothing was saved. Nodal checks it ' +
        'when it starts (`nodal-agents up`); a program started on its own must check it first.',
    );
  }
  return key;
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(`enc:${VERSION}:`);
}

/**
 * Encrypt `plaintext`. Without `key`, with the master key, and only once a
 * check against the database accepted it in this process
 * (`acceptMasterKeyForEncryption`): a value encrypted with a key that opens
 * nothing else in the database could never be read with the right one.
 */
export function encrypt(plaintext: string, key?: Buffer): string {
  if (plaintext === '') return '';
  key ??= keyForEncryption();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

export function decrypt(blob: string, key?: Buffer): string {
  if (blob === '') return '';
  key ??= loadMasterKey();
  if (!isEncrypted(blob)) {
    throw new Error('secrets: value is not encrypted (missing enc:v1: prefix)');
  }
  const parts = blob.split(':');
  if (parts.length !== 5) throw new Error('secrets: malformed ciphertext');
  const [, , ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) throw new Error('secrets: malformed ciphertext');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ct = Buffer.from(ctB64, 'base64');
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString('utf-8');
}

/** Returns the last 4 chars of a plaintext secret for UI display. */
export function last4(plaintext: string): string {
  if (plaintext.length <= 4) return plaintext;
  return plaintext.slice(-4);
}

/** Test-only: reset the cached master key so tests can swap key files. */
export function _resetMasterKeyCacheForTests(opts: { keepChecked?: boolean } = {}): void {
  cachedMasterKey = null;
  if (!opts.keepChecked) checkedMasterKeys.clear();
}

/**
 * Test-only: inject a deterministic master key into the cache so tests don't
 * touch the real ~/.nodalai/secrets.key. Must be exactly 32 bytes.
 */
export function _setMasterKeyForTests(buf: Buffer): void {
  if (buf.length !== KEY_BYTES) {
    throw new Error(`secrets: test master key must be ${KEY_BYTES} bytes, got ${buf.length}`);
  }
  cachedMasterKey = buf;
  checkedMasterKeys.set(masterKeyPath(), Buffer.from(buf));
}

// ─── Key check value (FA-07) ─────────────────────────────────────────────────
//
// A key file that exists is not proof that it is THE key: a copy of the
// database restored next to another install's key, or a key minted on a new
// machine before the data was copied over, passes every "is the file there"
// test and then fails credential by credential, at first use. The database
// therefore keeps a check value, a known text encrypted with the key it was
// encrypted with; a start opens it with the key file before anything else
// reads a secret (packages/db/src/queries/master-key-guard.ts).

const MASTER_KEY_CHECK_TEXT = 'nodal-agents master key check v1';

/** The check value for `key`: a known text, encrypted with it. */
export function masterKeyCheckValue(key: Buffer): string {
  return encrypt(MASTER_KEY_CHECK_TEXT, key);
}

/** True when `check` was made with `key`. Any failure to open it is a no. */
export function masterKeyMatchesCheck(check: string, key: Buffer): boolean {
  try {
    return decrypt(check, key) === MASTER_KEY_CHECK_TEXT;
  } catch {
    return false;
  }
}

/** True when `blob` opens with `key` (a stored secret, used to recognise the key). */
export function decryptsWith(blob: string, key: Buffer): boolean {
  try {
    decrypt(blob, key);
    return true;
  } catch {
    return false;
  }
}
