// secrets-at-boot.test.ts — a runner started WITHOUT `up` checks the master key
// against its database before anything encrypts (Codex on #1217, P1-4).
//
// The runner's own boot step (`prepareSecretsAtBoot`) on a real database
// (pglite) and a real Nodal folder in the temporary directory: the user's
// profile folder points there too, so the instance registry is written there
// and nowhere else.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spinUpTestDb } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { eq, credentials, entities, entityLlmKeys, users } from '@nodal-agents/db';
import {
  _resetMasterKeyCacheForTests,
  decrypt,
  encrypt,
  isEncrypted,
  readMasterKeyFile,
} from '@nodal-agents/secrets';
import { prepareSecretsAtBoot } from '../../bootstrap/secrets-at-boot.ts';

let root: string;
let keyPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-secrets-boot-'));
  const user = join(root, 'user');
  const home = join(root, 'nodal home');
  mkdirSync(user, { recursive: true });
  vi.stubEnv('USERPROFILE', user);
  vi.stubEnv('HOME', user);
  vi.stubEnv('NODALAI_HOME', home);
  keyPath = join(home, 'secrets.key');
  _resetMasterKeyCacheForTests();
});

afterEach(() => {
  _resetMasterKeyCacheForTests();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seed(db: TestDb): Promise<{ userId: string; llmKeyId: string }> {
  const [user] = await db
    .insert(users)
    .values({ email: `boot-${Date.now()}-${Math.random()}@example.com` })
    .returning();
  if (!user) throw new Error('seed user');
  const [entity] = await db
    .insert(entities)
    .values({ userId: user.id, name: 'E', slug: `e-${Date.now()}-${Math.random()}` })
    .returning();
  if (!entity) throw new Error('seed entity');
  // A plaintext key from before Brique 26: the migration encrypts it at boot.
  const [row] = await db
    .insert(entityLlmKeys)
    .values({
      entityId: entity.id,
      provider: 'anthropic',
      apiKey: 'sk-ant-plaintext-1234',
      apiKeyLast4: '',
      nickname: 'Legacy',
      isActive: true,
    })
    .returning();
  if (!row) throw new Error('seed llm key');
  return { userId: user.id, llmKeyId: row.id };
}

async function llmKey(db: TestDb, id: string): Promise<string> {
  const [row] = await db
    .select({ apiKey: entityLlmKeys.apiKey })
    .from(entityLlmKeys)
    .where(eq(entityLlmKeys.id, id));
  return row?.apiKey ?? '';
}

describe('the runner checks the master key before it encrypts @cap:installer-et-demarrer/moteur', () => {
  it('a missing key file over a database holding secrets: refused, no key minted, nothing encrypted', async () => {
    const { db } = await spinUpTestDb();
    const { userId, llmKeyId } = await seed(db);
    // A secret encrypted with the install's original key, whose file is gone.
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', Buffer.alloc(32, 0x5a)),
    });

    await expect(prepareSecretsAtBoot(db)).rejects.toThrow(
      `${keyPath} is missing, but the database already has a stored OAuth credential encrypted with it`,
    );
    expect(existsSync(keyPath)).toBe(false);
    expect(await llmKey(db, llmKeyId)).toBe('sk-ant-plaintext-1234');
  });

  it('a replaced key file: refused before the migration encrypts with it', async () => {
    const { db } = await spinUpTestDb();
    const { userId, llmKeyId } = await seed(db);
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', Buffer.alloc(32, 0x5a)),
    });
    mkdirSync(join(root, 'nodal home'), { recursive: true });
    const other = Buffer.alloc(32, 0x6b).toString('base64');
    writeFileSync(keyPath, other);

    await expect(prepareSecretsAtBoot(db)).rejects.toThrow(/is not the key this database/);
    expect(readFileSync(keyPath, 'utf-8')).toBe(other);
    expect(await llmKey(db, llmKeyId)).toBe('sk-ant-plaintext-1234');
  });

  it('a new install: the key is created by the check, and the migration encrypts with THAT key', async () => {
    const { db } = await spinUpTestDb();
    const { llmKeyId } = await seed(db);

    await prepareSecretsAtBoot(db);

    const key = readMasterKeyFile(keyPath);
    expect(key).not.toBeNull();
    const stored = await llmKey(db, llmKeyId);
    expect(isEncrypted(stored)).toBe(true);
    expect(decrypt(stored, key!)).toBe('sk-ant-plaintext-1234');
  });

  it('a database holding secrets of two keys: the runner starts, says it with the count by kind, and encrypts with the key on disk', async () => {
    const { db } = await spinUpTestDb();
    const { userId, llmKeyId } = await seed(db);
    const onDisk = Buffer.alloc(32, 0x6b);
    for (const [name, key] of [
      ['opens', onDisk],
      ['lost-1', Buffer.alloc(32, 0x5a)],
      ['lost-2', Buffer.alloc(32, 0x5a)],
    ] as const) {
      await db.insert(credentials).values({
        ownerUserId: userId,
        name,
        type: 'google-oauth',
        payload: encrypt('{"accessToken":"x"}', key),
      });
    }
    mkdirSync(join(root, 'nodal home'), { recursive: true });
    writeFileSync(keyPath, onDisk.toString('base64'));
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });

    await prepareSecretsAtBoot(db);

    expect(warned.filter((l) => l.includes('MASTER_KEY'))).toEqual([
      `[secrets] MASTER_KEY_SOME_UNREADABLE: 2 of the 3 secrets stored in the database do not ` +
        `open with the master key file ${keyPath}: 2 × a stored OAuth credential. They were ` +
        'encrypted with another key. Nodal started; they stay unreadable until the key they ' +
        'were encrypted with is put back, or until they are entered again.',
    ]);
    // The migration ran, with the key on disk, the one the check accepted.
    expect(decrypt(await llmKey(db, llmKeyId), onDisk)).toBe('sk-ant-plaintext-1234');
    vi.restoreAllMocks();
  });
});
