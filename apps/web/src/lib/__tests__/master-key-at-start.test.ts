// master-key-at-start.test.ts — the dashboard checks the master key against
// its database when it starts, and encrypts nothing before (instrumentation-node.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import { credentials } from '@nodal-agents/db';
import { _resetMasterKeyCacheForTests, decrypt, encrypt } from '@nodal-agents/secrets';
import type * as PrivateFolderModule from '@nodal-agents/shared/private-folder';
import { checkMasterKeyAtStart } from '../../instrumentation-node';
import { register } from '../../instrumentation';

/** When on, the Nodal folder cannot be made private (another account's, as the reader would say). */
const privacy = vi.hoisted(() => ({ fails: false }));

vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const actual = await importOriginal<typeof PrivateFolderModule>();
  return {
    ...actual,
    makeFolderPrivate: (dir: string, files?: readonly string[]) => {
      if (privacy.fails) {
        throw new actual.PrivateFolderError(
          'PRIVATE_FOLDER_NOT_PRIVATE',
          dir,
          'its owner is S-1-5-21-1-2-3-1002, another account, which could change who may open it; nothing was changed',
        );
      }
      return actual.makeFolderPrivate(dir, files);
    },
  };
});

// The database of a dashboard started on its own: none answers here, as when
// it is down. Used only if the start goes on to the key check.
vi.mock('../server', () => ({
  getDb: () => {
    throw new Error('the database did not answer');
  },
}));

let root: string;
let keyPath: string;
let said: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-web-key-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('NODALAI_HOME', home);
  vi.stubEnv('USERPROFILE', join(root, 'user'));
  vi.stubEnv('HOME', join(root, 'user'));
  keyPath = join(home, 'secrets.key');
  _resetMasterKeyCacheForTests();
  said = [];
  const keep = (...args: unknown[]): void => {
    said.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});

afterEach(() => {
  privacy.fails = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
};

describe('the dashboard checks the master key when it starts @cap:installer-et-demarrer/moteur', () => {
  it('the key that opens the database: accepted, and what the dashboard saves is encrypted with it', async () => {
    const { db } = await spinUpTestDb();
    const { userId } = await seedMinimal(db);
    const key = Buffer.alloc(32, 0x4d);
    writeFileSync(keyPath, key.toString('base64'));
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', key),
    });
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_NOT_CHECKED');

    await checkMasterKeyAtStart(db);

    expect(decrypt(encrypt('sk-new'), key)).toBe('sk-new');
    expect(said).toEqual([]);
  });

  it('no key file: said with its code, no key created, and nothing is encrypted', async () => {
    const { db } = await spinUpTestDb();

    await checkMasterKeyAtStart(db);

    expect(said).toHaveLength(1);
    expect(said[0]).toContain(
      `[secrets] MASTER_KEY_ABSENT: The master key file ${keyPath} does not exist.`,
    );
    expect(said[0]).toContain('The dashboard saves no secret until this is fixed.');
    expect(existsSync(keyPath)).toBe(false);
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_ABSENT');
  });

  it('a key that opens nothing in the database: said, and nothing is encrypted with it', async () => {
    const { db } = await spinUpTestDb();
    const { userId } = await seedMinimal(db);
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', Buffer.alloc(32, 0x11)),
    });
    writeFileSync(keyPath, Buffer.alloc(32, 0x22).toString('base64'));

    await checkMasterKeyAtStart(db);

    expect(said[0]).toContain('is not the key this database was encrypted with');
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_NOT_CHECKED');
  });
});

describe('the dashboard opens the Nodal folder when it starts, and does not start on one that cannot be private @cap:installer-et-demarrer/moteur', () => {
  it('a folder that cannot be private: the start throws with its code and the way out, before the key is even looked at', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    privacy.fails = true;
    const err = await register().then(
      () => null,
      (e: unknown) => e as Error & { code?: string },
    );
    expect(err?.code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    expect(err?.message).toContain('Nodal did not start');
    expect(err?.message).toContain('NODALAI_HOME');
    // The key check never ran: it would have said that the database did not answer.
    expect(said).toEqual([]);
  });

  it('a folder that can be private: opened, then the key is checked', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await register();
    // What the opening changed, if anything (a temporary folder may let others
    // in), then the key check.
    expect(said.at(-1)).toContain('the database did not answer');
    expect(said.slice(0, -1).every((line) => line.startsWith('Nodal made '))).toBe(true);
  });
});
