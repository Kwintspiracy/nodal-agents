// master-key-at-start.test.ts — the dashboard opens the Nodal folder and checks
// the master key against its database when it starts, by the runner's rule
// (instrumentation-node.ts). A refusal ends its process: it never serves
// without them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import { credentials } from '@nodal-agents/db';
import type { AnyDrizzleDb } from '@nodal-agents/db';
import { _resetMasterKeyCacheForTests, decrypt, encrypt } from '@nodal-agents/secrets';
import type * as PrivateFolderModule from '@nodal-agents/shared/private-folder';
import { startDashboard } from '../../instrumentation-node';
import { register } from '../../instrumentation';

/** When on, the Nodal folder cannot be made private (another account's, as the reader would say). */
const privacy = vi.hoisted(() => ({ fails: false }));

// The folder's privacy itself is proved where it is decided (packages/shared,
// private-folder and nodal-instances tests). Here only its place in the start:
// a refusal stops it before the key is looked at. The real reader is not run:
// on a loaded CI Windows runner its PowerShell call once took more than its
// 20 s bound, and these cases are about the key.
vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const actual = await importOriginal<typeof PrivateFolderModule>();
  return {
    ...actual,
    makeFolderPrivate: (dir: string) => {
      if (privacy.fails) {
        throw new actual.PrivateFolderError(
          'PRIVATE_FOLDER_NOT_PRIVATE',
          dir,
          'its owner is S-1-5-21-1-2-3-1002, another account, which could change who may open it; nothing was changed',
        );
      }
      return [];
    },
    assertPrivateFolder: () => undefined,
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
/** The exit codes the dashboard asked for. */
let exits: number[];
const exit = (code: number): void => {
  exits.push(code);
};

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
  exits = [];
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

/** Starts the dashboard; the error it ends with, or null when it serves. */
async function start(db?: AnyDrizzleDb): Promise<(Error & { code?: string }) | null> {
  return startDashboard({ ...(db ? { db } : {}), exit }).then(
    () => null,
    (e: unknown) => e as Error & { code?: string },
  );
}

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
};

describe("the dashboard checks the master key when it starts, by the runner's rule, and does not start on a refusal @cap:installer-et-demarrer/moteur", () => {
  it('the key that opens the database: it serves, and what it saves is encrypted with that key', async () => {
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

    expect(await start(db)).toBeNull();

    expect(exits).toEqual([]);
    expect(decrypt(encrypt('sk-new'), key)).toBe('sk-new');
    expect(said).toEqual([]);
  });

  it('a key that opens nothing in the database: it does not start, the reason said, nothing encrypted', async () => {
    const { db } = await spinUpTestDb();
    const { userId } = await seedMinimal(db);
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', Buffer.alloc(32, 0x11)),
    });
    writeFileSync(keyPath, Buffer.alloc(32, 0x22).toString('base64'));

    const err = await start(db);

    expect(exits).toEqual([1]);
    expect(err?.message).toContain('none of the secrets stored in the database opens with it');
    expect(said.at(-1)).toContain(keyPath);
    expect(said.at(-1)).toContain('[nodal] The dashboard did not start.');
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_NOT_CHECKED');
  });

  it('no key file beside a database that holds secrets: it does not start, and no key is created', async () => {
    const { db } = await spinUpTestDb();
    const { userId } = await seedMinimal(db);
    await db.insert(credentials).values({
      ownerUserId: userId,
      name: 'cred',
      type: 'google-oauth',
      payload: encrypt('{"accessToken":"x"}', Buffer.alloc(32, 0x11)),
    });

    const err = await start(db);

    expect(exits).toEqual([1]);
    expect(err?.message).toContain(keyPath);
    expect(said.at(-1)).toContain('[nodal] The dashboard did not start.');
    expect(existsSync(keyPath)).toBe(false);
  });

  it('no key file beside a database that holds none: the key is created, as the runner would, and it serves', async () => {
    const { db } = await spinUpTestDb();

    expect(await start(db)).toBeNull();

    expect(exits).toEqual([]);
    const key = Buffer.from(readFileSync(keyPath, 'utf-8').trim(), 'base64');
    expect(key).toHaveLength(32);
    expect(decrypt(encrypt('sk-new'), key)).toBe('sk-new');
  });

  it("a database that does not answer: it does not start, and says so with the database's error", async () => {
    writeFileSync(keyPath, Buffer.alloc(32, 0x4d).toString('base64'));

    // No database given: the dashboard's own, which does not answer here.
    const err = await start();

    expect(exits).toEqual([1]);
    expect(err?.message).toBe('the database did not answer');
    expect(said.at(-1)).toBe(
      '[nodal] the database did not answer\n[nodal] The dashboard did not start.',
    );
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_NOT_CHECKED');
  });
});

describe('the dashboard opens the Nodal folder when it starts, and does not start on one that cannot be private @cap:installer-et-demarrer/moteur', () => {
  it('a folder that cannot be private: it does not start, with the code and the way out, before the key is looked at', async () => {
    privacy.fails = true;
    writeFileSync(keyPath, Buffer.alloc(32, 0x4d).toString('base64'));

    const err = await start();

    expect(exits).toEqual([1]);
    expect(err?.code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^\[nodal\] PRIVATE_FOLDER_NOT_PRIVATE: /);
    expect(said[0]).toContain('Nodal did not start');
    expect(said[0]).toContain('NODALAI_HOME');
    // The key check never ran: it would have said that the database did not answer.
    expect(said[0]).not.toContain('the database did not answer');
  });

  it('register, the start Next.js calls: a refusal ends the process with exit code 1', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const ended: unknown[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      ended.push(code);
    }) as never);
    privacy.fails = true;

    await expect(register()).rejects.toMatchObject({ code: 'PRIVATE_FOLDER_NOT_PRIVATE' });

    expect(ended).toEqual([1]);
  });
});
