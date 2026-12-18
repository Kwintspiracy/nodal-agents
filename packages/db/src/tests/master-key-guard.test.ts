// master-key-guard.test.ts
// Unit tests for packages/db/src/queries/master-key-guard.ts (I-6)
// Uses pglite (spinUpTestDb) so no external DB is needed.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { makeFolderPrivate } from '@nodal-agents/shared/private-folder';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  encrypt,
  masterKeyMatchesCheck,
  readMasterKeyFile,
  _setMasterKeyForTests,
  _resetMasterKeyCacheForTests,
} from '@nodal-agents/secrets';
import { spinUpTestDb, seedMinimal } from './helpers.ts';
import type { TestDb } from './helpers.ts';
import {
  credentials,
  entityLlmKeys,
  connectors,
  mcpServers,
  channelBindings,
  agents,
  webhookTriggers,
  appSettings,
} from '../schema/index.ts';
import {
  acceptMasterKeyFromDatabase,
  assertMasterKeyRestorable,
  describeUnreadableSecrets,
  MASTER_KEY_CHECK_SETTING,
} from '../queries/master-key-guard.ts';

let db: TestDb;
let userId: string;
let entityId: string;

beforeAll(async () => {
  _setMasterKeyForTests(Buffer.alloc(32, 0x11));
  const result = await spinUpTestDb();
  db = result.db;
  const seed = await seedMinimal(db);
  userId = seed.userId;
  entityId = seed.entityId;
});

afterAll(() => {
  _resetMasterKeyCacheForTests();
});

// ── tmp key-path helpers ──────────────────────────────────────────────────────

let tmpDir: string;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function missingKeyPath(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-masterkey-test-'));
  // As Nodal opens its folder: private, so a key may be written there.
  makeFolderPrivate(tmpDir);
  return join(tmpDir, 'secrets.key'); // never written — simulates "missing"
}

function presentKeyPath(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-masterkey-test-'));
  // As Nodal opens its folder: private, so a key may be written there.
  makeFolderPrivate(tmpDir);
  const path = join(tmpDir, 'secrets.key');
  writeFileSync(path, Buffer.alloc(32, 0x22).toString('base64'), 'utf-8');
  return path;
}

describe('assertMasterKeyRestorable', () => {
  it('is a no-op when the key file is present, regardless of DB content', async () => {
    await expect(
      assertMasterKeyRestorable(db, { keyPath: presentKeyPath() }),
    ).resolves.toMatchObject({ unreadable: [] });
  });

  it('is a no-op when the key is missing but the DB has nothing encrypted (fresh install)', async () => {
    // seedMinimal's entity_llm_keys row has apiKey: '' — not encrypted, no
    // credentials rows exist yet.
    await expect(
      assertMasterKeyRestorable(db, { keyPath: missingKeyPath() }),
    ).resolves.toMatchObject({ unreadable: [] });
  });

  it('throws when the key is missing and a credential row exists', async () => {
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'test-cred',
      type: 'google-oauth',
      payload: encrypt(JSON.stringify({ accessToken: 'x' })),
    });

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /OAuth credential/,
    );

    // cleanup so later tests in this file aren't affected
    await db.delete(credentials).where(eq(credentials.ownerUserId, userId));
  });

  it('throws when the key is missing and an encrypted LLM key exists', async () => {
    await db
      .update(entityLlmKeys)
      .set({ apiKey: encrypt('sk-test-secret') })
      .where(eq(entityLlmKeys.entityId, entityId));

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /LLM API key/,
    );

    // restore to empty so it doesn't leak into other tests
    await db.update(entityLlmKeys).set({ apiKey: '' }).where(eq(entityLlmKeys.entityId, entityId));
  });

  it('does not flag a plaintext (pre-Brique-26) LLM key as encrypted', async () => {
    await db
      .update(entityLlmKeys)
      .set({ apiKey: 'sk-plaintext-legacy' })
      .where(eq(entityLlmKeys.entityId, entityId));

    await expect(
      assertMasterKeyRestorable(db, { keyPath: missingKeyPath() }),
    ).resolves.toMatchObject({ unreadable: [] });

    await db.update(entityLlmKeys).set({ apiKey: '' }).where(eq(entityLlmKeys.entityId, entityId));
  });

  // SEC-4: the guard must also cover connectors + mcp servers, or an install
  // whose ONLY secret is one of those would still get a silent re-mint.
  it('throws when the key is missing and an encrypted connector exists', async () => {
    await db.insert(connectors).values({
      entityId,
      name: 'test-conn',
      slug: 'test-conn',
      apiKey: encrypt('sk-connector-secret'),
    });

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /connector API key/,
    );

    await db.delete(connectors).where(eq(connectors.entityId, entityId));
  });

  it('throws when the key is missing and an MCP server has an encrypted env value', async () => {
    await db.insert(mcpServers).values({
      entityId,
      name: 'test-mcp',
      slug: 'test-mcp',
      transport: 'stdio',
      command: 'npx',
      envVars: { TOKEN: encrypt('ghp_secret') },
    });

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /MCP server secret/,
    );

    await db.delete(mcpServers).where(eq(mcpServers.entityId, entityId));
  });
  // ── Channel + webhook secrets (encrypted at rest 2026-08-28) ──────────────
  //
  // Same SEC-4 reasoning as the connector/MCP cases above: an install whose
  // ONLY secrets are a Discord bot token, a Telegram token or a webhook secret
  // would otherwise get a SILENT key re-mint on boot, leaving every bot and
  // webhook permanently undecryptable with no warning. Found by codex review
  // on PR #40 — the columns were encrypted without being added to this guard.

  it('throws when the key is missing and an encrypted channel binding exists', async () => {
    const seed = await seedMinimal(db);
    await db.insert(channelBindings).values({
      entityId,
      agentId: seed.agentId,
      channel: 'discord',
      credentials: encrypt(JSON.stringify({ botToken: 'discord-secret' })),
    });

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /channel credential/,
    );

    await db.delete(channelBindings).where(eq(channelBindings.agentId, seed.agentId));
  });

  it('does not flag a legacy PLAINTEXT channel binding as encrypted', async () => {
    // A pre-migration row does not depend on the key at all, so it must not
    // block a boot that would otherwise legitimately mint a fresh one.
    const seed = await seedMinimal(db);
    await db.insert(channelBindings).values({
      entityId,
      agentId: seed.agentId,
      channel: 'discord',
      credentials: JSON.stringify({ botToken: 'plaintext-legacy' }),
    });

    await expect(
      assertMasterKeyRestorable(db, { keyPath: missingKeyPath() }),
    ).resolves.toMatchObject({ unreadable: [] });

    await db.delete(channelBindings).where(eq(channelBindings.agentId, seed.agentId));
  });

  it('throws when the key is missing and an encrypted telegram bot token exists', async () => {
    const seed = await seedMinimal(db);
    await db
      .update(agents)
      .set({ telegramBotToken: encrypt('123456:TELEGRAM') })
      .where(eq(agents.id, seed.agentId));

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /channel credential/,
    );

    await db.update(agents).set({ telegramBotToken: null }).where(eq(agents.id, seed.agentId));
  });

  it('throws when the key is missing and an encrypted webhook secret exists', async () => {
    const seed = await seedMinimal(db);
    await db.insert(webhookTriggers).values({
      entityId,
      agentId: seed.agentId,
      name: 'guard-hook',
      slug: `guard-hook-${Date.now()}`,
      taskTemplate: 'x',
      secret: encrypt('a'.repeat(32)),
    });

    await expect(assertMasterKeyRestorable(db, { keyPath: missingKeyPath() })).rejects.toThrow(
      /webhook secret/,
    );

    await db.delete(webhookTriggers).where(eq(webhookTriggers.agentId, seed.agentId));
  });
});

// ── The key check value (FA-07): a key file that is THERE but is not THE key ──

describe('assertMasterKeyRestorable: the key check value @cap:installer-et-demarrer/moteur', () => {
  const keyA = Buffer.alloc(32, 0xa1);
  const keyB = Buffer.alloc(32, 0xb2);
  let checkDb: TestDb;
  let checkUser: string;
  let dir: string;

  beforeAll(async () => {
    checkDb = (await spinUpTestDb()).db;
    checkUser = (await seedMinimal(checkDb)).userId;
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function keyFile(key: Buffer | null): string {
    // A space and non-ASCII characters, as a real profile folder can have.
    dir = mkdtempSync(join(tmpdir(), 'nodal clé '));
    // As Nodal opens its folder: private, so a key may be written there.
    makeFolderPrivate(dir);
    const path = join(dir, 'secrets.key');
    if (key) writeFileSync(path, key.toString('base64'), 'utf-8');
    return path;
  }

  async function storedCheck(): Promise<string> {
    const [row] = await checkDb
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, MASTER_KEY_CHECK_SETTING));
    return row?.value ?? '';
  }

  async function reset(): Promise<void> {
    await checkDb.delete(appSettings).where(eq(appSettings.key, MASTER_KEY_CHECK_SETTING));
    await checkDb.delete(credentials).where(eq(credentials.ownerUserId, checkUser));
  }

  it('a new install: the key file is created at start and the database gets its check value', async () => {
    await reset();
    const path = keyFile(null);
    await assertMasterKeyRestorable(checkDb, { keyPath: path });
    const created = readMasterKeyFile(path);
    expect(created).not.toBeNull();
    expect(masterKeyMatchesCheck(await storedCheck(), created!)).toBe(true);
  });

  it('a REPLACED key file is refused at start, with the file named, and nothing is rewritten', async () => {
    await reset();
    await checkDb.insert(credentials).values({
      ownerUserId: checkUser,
      name: 'cred-a',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', keyA),
    });
    await assertMasterKeyRestorable(checkDb, { keyPath: keyFile(keyA) });
    const check = await storedCheck();
    expect(masterKeyMatchesCheck(check, keyA)).toBe(true);

    const replaced = keyFile(keyB);
    await expect(assertMasterKeyRestorable(checkDb, { keyPath: replaced })).rejects.toThrow(
      `The master key file ${replaced} is not the key this database was encrypted with`,
    );
    expect(await storedCheck()).toBe(check);
  });

  it('an install from before the check value: the right key is recognised by its secrets', async () => {
    await reset();
    await checkDb.insert(credentials).values({
      ownerUserId: checkUser,
      name: 'cred-old',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"y"}', keyA),
    });
    await assertMasterKeyRestorable(checkDb, { keyPath: keyFile(keyA) });
    expect(masterKeyMatchesCheck(await storedCheck(), keyA)).toBe(true);
  });

  it('an install from before the check value, with another key: refused, no check written', async () => {
    await reset();
    await checkDb.insert(credentials).values({
      ownerUserId: checkUser,
      name: 'cred-old',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"y"}', keyA),
    });
    await expect(assertMasterKeyRestorable(checkDb, { keyPath: keyFile(keyB) })).rejects.toThrow(
      /none of the secrets stored in the database opens with it/,
    );
    expect(await storedCheck()).toBe('');
  });

  async function seedTwoKeys(): Promise<void> {
    // The older secrets, encrypted with the original key (A)...
    for (const name of ['cred-a1', 'cred-a2']) {
      await checkDb.insert(credentials).values({
        ownerUserId: checkUser,
        name,
        type: 'google-oauth',
        payload: encrypt('{"accessToken":"a"}', keyA),
      });
    }
    // ...and one written after A was lost and B minted in its place.
    await checkDb.insert(credentials).values({
      ownerUserId: checkUser,
      name: 'cred-b',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"b"}', keyB),
    });
  }

  it('a database holding secrets of TWO keys starts, like before, and says at each start which ones the key does not open', async () => {
    await reset();
    await seedTwoKeys();
    const path = keyFile(keyB);
    for (const start of [1, 2]) {
      const report = await assertMasterKeyRestorable(checkDb, { keyPath: path });
      expect({ start, ...report }).toEqual({
        start,
        keyPath: path,
        total: 3,
        unreadable: [{ what: 'a stored OAuth credential', count: 2 }],
      });
      expect(describeUnreadableSecrets(report)).toBe(
        `MASTER_KEY_SOME_UNREADABLE: 2 of the 3 secrets stored in the database do not open ` +
          `with the master key file ${path}: 2 × a stored OAuth credential. They were ` +
          'encrypted with another key. Nodal started; they stay unreadable until the key ' +
          'they were encrypted with is put back, or until they are entered again.',
      );
      // The check value is written for the key that opens one of them.
      expect(masterKeyMatchesCheck(await storedCheck(), keyB)).toBe(true);
    }
    // With the original key the same database starts too, and the count turns around.
    const withA = await assertMasterKeyRestorable(checkDb, { keyPath: keyFile(keyA) });
    expect(withA.unreadable).toEqual([{ what: 'a stored OAuth credential', count: 1 }]);
    expect(masterKeyMatchesCheck(await storedCheck(), keyA)).toBe(true);
  });

  it('a key that opens NOTHING the database holds is refused, whatever the check value says', async () => {
    await reset();
    await checkDb.insert(credentials).values({
      ownerUserId: checkUser,
      name: 'cred-a',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"a"}', keyA),
    });
    const path = keyFile(keyB);
    await expect(assertMasterKeyRestorable(checkDb, { keyPath: path })).rejects.toThrow(
      `The master key file ${path} is not the key this database was encrypted with`,
    );
    expect(await storedCheck()).toBe('');
  });

  it('the start check is the only creator: a program that only checks never creates a key, never writes the check value', async () => {
    await reset();
    const absent = keyFile(null);
    await expect(acceptMasterKeyFromDatabase(checkDb, { keyPath: absent })).rejects.toMatchObject({
      code: 'MASTER_KEY_ABSENT',
    });
    expect(readMasterKeyFile(absent)).toBeNull();
    expect(await storedCheck()).toBe('');

    await seedTwoKeys();
    const path = keyFile(keyB);
    const report = await acceptMasterKeyFromDatabase(checkDb, { keyPath: path });
    expect(report.unreadable).toEqual([{ what: 'a stored OAuth credential', count: 2 }]);
    expect(await storedCheck()).toBe('');
    await expect(
      acceptMasterKeyFromDatabase(checkDb, { keyPath: keyFile(Buffer.alloc(32, 0xc3)) }),
    ).rejects.toThrow(/is not the key this database was encrypted with/);
  });

  it('a key file that exists but is malformed is refused as such, never as "missing"', async () => {
    await reset();
    const path = keyFile(null);
    writeFileSync(path, 'not-a-key');
    await expect(assertMasterKeyRestorable(checkDb, { keyPath: path })).rejects.toThrow(
      /malformed/,
    );
    expect(readFileSync(path, 'utf-8')).toBe('not-a-key');
  });
});
