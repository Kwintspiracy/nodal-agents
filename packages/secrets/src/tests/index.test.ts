import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { makeFolderPrivate } from '@nodal-agents/shared/private-folder';
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import {
  encrypt,
  decrypt,
  isEncrypted,
  last4,
  masterKeyPath,
  createMasterKeyFile,
  masterKeyCheckValue,
  masterKeyMatchesCheck,
  readMasterKeyFile,
  _resetMasterKeyCacheForTests,
  acceptMasterKeyForEncryption,
  loadMasterKey,
  type MasterKeyError,
} from '../index.ts';

describe('@nodal-agents/secrets', () => {
  // Use a fresh temp dir + key per test so we never touch ~/.nodalai/secrets.key.
  let tmp: string;
  let keyPath: string;

  beforeEach(() => {
    _resetMasterKeyCacheForTests();
    tmp = mkdtempSync(join(tmpdir(), 'nodalai-secrets-test-'));
    // As Nodal opens its folder: private, so a key may be written there.
    makeFolderPrivate(tmp);
    keyPath = join(tmp, 'secrets.key');
  });

  afterEach(() => {
    _resetMasterKeyCacheForTests();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe('createMasterKeyFile / loadMasterKey', () => {
    it('creates a 32-byte key file when absent', () => {
      const key = createMasterKeyFile(keyPath);
      expect(key.length).toBe(32);
      expect(existsSync(keyPath)).toBe(true);
      const onDisk = Buffer.from(readFileSync(keyPath, 'utf-8').trim(), 'base64');
      expect(onDisk.equals(key)).toBe(true);
    });

    it('reuses an existing key file', () => {
      const key1 = createMasterKeyFile(keyPath);
      _resetMasterKeyCacheForTests();
      const key2 = loadMasterKey(keyPath);
      expect(key1.equals(key2)).toBe(true);
    });

    it('caches the key across calls without disk I/O', () => {
      createMasterKeyFile(keyPath);
      const key1 = loadMasterKey(keyPath);
      // Now corrupt the file — cached key should still be returned.
      writeFileSync(keyPath, 'garbage', 'utf-8');
      const key2 = loadMasterKey(keyPath);
      expect(key1.equals(key2)).toBe(true);
    });

    it('throws if the file exists but is malformed (wrong length)', () => {
      writeFileSync(keyPath, Buffer.from('short').toString('base64'), 'utf-8');
      expect(() => loadMasterKey(keyPath)).toThrow(/malformed/);
    });

    it('persists the key with mode 0600 on Unix', () => {
      createMasterKeyFile(keyPath);
      const stat = statSync(keyPath);
      // On Unix, lower 9 bits encode rwx perms — expect 0600 (-rw-------).
      // On Windows, NTFS doesn't honor chmod and stat.mode is synthetic; skip the check.
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o600);
      }
    });

    it('returns a default path under the user homedir when no path is given', () => {
      const p = masterKeyPath();
      expect(p).toMatch(/[\\/]\.nodalai[\\/]secrets\.key$/);
    });
  });

  describe('isEncrypted', () => {
    it('returns true on encrypt() output', () => {
      const key = createMasterKeyFile(keyPath);
      expect(isEncrypted(encrypt('hello', key))).toBe(true);
    });

    it('returns false on plaintext', () => {
      expect(isEncrypted('')).toBe(false);
      expect(isEncrypted('sk-test12345')).toBe(false);
      expect(isEncrypted('enc:v0:foo')).toBe(false);
      expect(isEncrypted('enc:v2:foo')).toBe(false);
    });
  });

  describe('encrypt / decrypt round-trip', () => {
    it.each([
      ['empty', ''],
      ['1 char', 'x'],
      ['16 chars', 'sk-ant-test12345'],
      ['typical key', 'sk-ant-api03-1234567890abcdefghijklmnop'], // secrets:allow (fake fixture)
      ['1k chars', 'a'.repeat(1000)],
      ['utf-8 multibyte', '🔐 secret avec accents éàù 你好'],
    ])('round-trips %s', (_label, plaintext) => {
      const key = createMasterKeyFile(keyPath);
      const ct = encrypt(plaintext, key);
      const pt = decrypt(ct, key);
      expect(pt).toBe(plaintext);
    });

    it('returns "" unchanged for empty plaintext (no encryption)', () => {
      const key = createMasterKeyFile(keyPath);
      expect(encrypt('', key)).toBe('');
      expect(decrypt('', key)).toBe('');
    });

    it('produces a fresh IV on every call (no determinism)', () => {
      const key = createMasterKeyFile(keyPath);
      const ciphertexts = new Set<string>();
      for (let i = 0; i < 1000; i++) {
        ciphertexts.add(encrypt('same-plaintext', key));
      }
      expect(ciphertexts.size).toBe(1000);
    });

    it('output starts with the version-prefixed marker', () => {
      const key = createMasterKeyFile(keyPath);
      expect(encrypt('hello', key).startsWith('enc:v1:')).toBe(true);
    });
  });

  describe('decrypt — failure modes', () => {
    it('throws on plaintext-looking input', () => {
      const key = createMasterKeyFile(keyPath);
      expect(() => decrypt('sk-test12345', key)).toThrow(/not encrypted/);
    });

    it('throws on malformed ciphertext (missing parts)', () => {
      const key = createMasterKeyFile(keyPath);
      expect(() => decrypt('enc:v1:onlyone', key)).toThrow(/malformed/);
      expect(() => decrypt('enc:v1::tag:ct', key)).toThrow(/malformed/);
    });

    it('throws when the auth tag is tampered with', () => {
      const key = createMasterKeyFile(keyPath);
      const ct = encrypt('confidential', key);
      // Flip the last char of the ciphertext segment (likely changes the tag's
      // verification — GCM detects tampering anywhere in IV/AAD/CT).
      const tampered = ct.slice(0, -1) + (ct.endsWith('A') ? 'B' : 'A');
      expect(() => decrypt(tampered, key)).toThrow();
    });

    it('throws when the wrong master key is used', () => {
      const keyA = createMasterKeyFile(keyPath);
      const ct = encrypt('mysecret', keyA);
      const keyB = randomBytes(32);
      expect(() => decrypt(ct, keyB)).toThrow();
    });
  });

  describe('last4', () => {
    it('returns the last 4 chars of a long string', () => {
      expect(last4('sk-ant-1234567890abcd')).toBe('abcd');
    });

    it('returns the whole string when ≤ 4 chars', () => {
      expect(last4('')).toBe('');
      expect(last4('ab')).toBe('ab');
      expect(last4('abcd')).toBe('abcd');
    });
  });
});

describe('the master key file: created once, never replaced @cap:installer-et-demarrer/moteur', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nodal clé ü '));
    // As Nodal opens its folder: private, so a key may be written there.
    makeFolderPrivate(tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a second creator gets the FIRST key, read back from the file, and the file is not rewritten', () => {
    const path = join(tmp, 'secrets.key');
    const first = createMasterKeyFile(path);
    const bytes = readFileSync(path);
    const second = createMasterKeyFile(path);
    expect(second.equals(first)).toBe(true);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it('an empty key file is an unusable file, never a missing one', () => {
    const path = join(tmp, 'secrets.key');
    writeFileSync(path, '');
    expect(() => readMasterKeyFile(path)).toThrow(/malformed/);
    expect(() => createMasterKeyFile(path)).toThrow();
    expect(readFileSync(path, 'utf-8')).toBe('');
  });

  it('the check value opens with its key and with no other', () => {
    const a = randomBytes(32);
    const check = masterKeyCheckValue(a);
    expect(masterKeyMatchesCheck(check, a)).toBe(true);
    expect(masterKeyMatchesCheck(check, randomBytes(32))).toBe(false);
  });
});

describe('the master key is created in ONE place, and encrypts only once checked @cap:installer-et-demarrer/moteur', () => {
  let home: string;

  beforeEach(() => {
    _resetMasterKeyCacheForTests();
    home = mkdtempSync(join(tmpdir(), 'nodal-key-home-'));
    // As Nodal opens its folder: private, so a key may be written there.
    makeFolderPrivate(home);
    vi.stubEnv('NODALAI_HOME', home);
    // The registry of instances lives in the user's folder: a temporary one,
    // so that no test leaves a record in the real profile.
    vi.stubEnv('USERPROFILE', join(home, 'user'));
    vi.stubEnv('HOME', join(home, 'user'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetMasterKeyCacheForTests();
    rmSync(home, { recursive: true, force: true });
  });

  const codeOf = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (err) {
      return (err as MasterKeyError).code;
    }
    return undefined;
  };

  it('reading a key that is not there says so, and creates nothing', () => {
    expect(codeOf(() => loadMasterKey())).toBe('MASTER_KEY_ABSENT');
    expect(
      codeOf(() => decrypt(`enc:v1:${'a'.repeat(16)}:${'b'.repeat(24)}:${'c'.repeat(8)}`)),
    ).toBe('MASTER_KEY_ABSENT');
    expect(existsSync(join(home, 'secrets.key'))).toBe(false);
  });

  it('encrypting with no key checked against the database is refused, and creates nothing', () => {
    // No key file: said as such, and none is created.
    expect(codeOf(() => encrypt('sk-test'))).toBe('MASTER_KEY_ABSENT');
    expect(existsSync(join(home, 'secrets.key'))).toBe(false);
    // A key file that is there but was never checked is refused the same way.
    const onDisk = createMasterKeyFile(join(home, 'secrets.key'));
    expect(codeOf(() => encrypt('sk-test'))).toBe('MASTER_KEY_NOT_CHECKED');
    expect(loadMasterKey().equals(onDisk)).toBe(true);
  });

  it('once the key on disk is checked, encrypt and decrypt use it', () => {
    const onDisk = createMasterKeyFile(join(home, 'secrets.key'));
    acceptMasterKeyForEncryption(onDisk);
    const blob = encrypt('sk-test');
    expect(decrypt(blob, onDisk)).toBe('sk-test');
    expect(decrypt(blob)).toBe('sk-test');
  });

  it('a key checked, then another key put in its file: encrypting is refused', () => {
    const path = join(home, 'secrets.key');
    acceptMasterKeyForEncryption(createMasterKeyFile(path));
    writeFileSync(path, randomBytes(32).toString('base64'));
    _resetMasterKeyCacheForTests({ keepChecked: true });
    expect(codeOf(() => encrypt('sk-test'))).toBe('MASTER_KEY_NOT_CHECKED');
  });

  it('a key checked by one copy of this module is the one every copy in the process encrypts with', async () => {
    // A bundler can load this module more than once in one process (the
    // dashboard checks the key in its start hook, and saves a secret from a
    // server action built apart; a reload during development). The check is
    // the process's, not one copy's.
    const onDisk = createMasterKeyFile(join(home, 'secrets.key'));
    acceptMasterKeyForEncryption(onDisk);
    vi.resetModules();
    const other = await import('../index.ts');
    expect(other.encrypt).not.toBe(encrypt); // a second copy indeed
    const blob = other.encrypt('sk-test');
    expect(decrypt(blob, onDisk)).toBe('sk-test');
  });
});
