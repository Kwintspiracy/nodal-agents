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

/** Set to refuse the Nodal folder, as the reader says of another account's. */
const privacy = vi.hoisted(() => ({
  refusal: null as string | null,
  code: undefined as 'PRIVATE_FOLDER_OTHER_OWNER' | undefined,
}));
const ANOTHER_OWNER =
  'its owner is S-1-5-21-1-2-3-1002, another account, which could change who may open it; nothing was changed';

// The permission reader is the shared stand-in (@nodal-agents/test-kit,
// private-folder-fake.ts): these cases are about the key and the order of the
// start, and where they need a refusal they set one. The real reader is proved
// by its own tests (see that file).
vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(await importOriginal<typeof PrivateFolderModule>(), privacy);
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
/** What the dashboard wrote on stderr (`error`) and as a warning. */
let said: string[];
/** The exit codes the dashboard asked for. */
let exits: number[];
const keep = (...args: unknown[]): void => {
  said.push(args.map(String).join(' '));
};
const deps = {
  exit: (code: number): void => {
    exits.push(code);
  },
  log: { error: keep, warn: keep },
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
});

afterEach(() => {
  privacy.refusal = null;
  privacy.code = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

/** Starts the dashboard; the error it ends with, or null when it serves. */
async function start(db?: AnyDrizzleDb): Promise<(Error & { code?: string }) | null> {
  return startDashboard(deps, db ? { db } : {}).then(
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
    expect(err?.message).toContain(keyPath);
    // The line written on stderr: the reason, then that it did not start.
    expect(said).toEqual([`[nodal] ${err?.message}\n[nodal] The dashboard did not start.`]);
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
    expect(said).toEqual([`[nodal] ${err?.message}\n[nodal] The dashboard did not start.`]);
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

  it("the runner creates the key between the dashboard's look and its creation: the dashboard keeps the runner's key", async () => {
    const { db } = await spinUpTestDb();
    const runnersKey = Buffer.alloc(32, 0x5a);
    // The dashboard reads the key file (none), then asks the database: at that
    // moment the runner, started with it, creates its key.
    let created = false;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'select' && !created) {
          created = true;
          writeFileSync(keyPath, runnersKey.toString('base64'));
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as AnyDrizzleDb;

    expect(await start(racing)).toBeNull();

    expect(created).toBe(true);
    expect(exits).toEqual([]);
    // One key, the runner's: the dashboard's creation lost, and it read the winner's.
    expect(readFileSync(keyPath, 'utf-8').trim()).toBe(runnersKey.toString('base64'));
    expect(decrypt(encrypt('sk-new'), runnersKey)).toBe('sk-new');
  });

  it("a database that does not answer: it does not start, and says so with the database's error", async () => {
    writeFileSync(keyPath, Buffer.alloc(32, 0x4d).toString('base64'));

    // No database given: the dashboard's own, which does not answer here.
    const err = await start();

    expect(exits).toEqual([1]);
    expect(err?.message).toBe('the database did not answer');
    expect(said).toEqual([
      '[nodal] the database did not answer\n[nodal] The dashboard did not start.',
    ]);
    expect(codeOf(() => encrypt('sk-new'))).toBe('MASTER_KEY_NOT_CHECKED');
  });
});

describe('the dashboard opens the Nodal folder when it starts, and does not start on one that cannot be private @cap:installer-et-demarrer/moteur', () => {
  it('a folder that cannot be private: it does not start, with the code and the way out, before the key is looked at', async () => {
    privacy.refusal = ANOTHER_OWNER;
    privacy.code = 'PRIVATE_FOLDER_OTHER_OWNER';
    writeFileSync(keyPath, Buffer.alloc(32, 0x4d).toString('base64'));

    const err = await start();

    expect(exits).toEqual([1]);
    expect(err?.code).toBe('PRIVATE_FOLDER_OTHER_OWNER');
    // The line written on stderr: the code, the reason, then that it did not start.
    expect(said).toEqual([`[nodal] ${err?.message}\n[nodal] The dashboard did not start.`]);
    expect(said[0]).toMatch(/^\[nodal\] PRIVATE_FOLDER_OTHER_OWNER: /);
    expect(said[0]).toContain(ANOTHER_OWNER);
    expect(said[0]).toContain('Nodal did not start');
    // Its owner follows the folder: the way out is the owner, never a move.
    expect(said[0]).toContain('Make the account running Nodal the owner of the path named above');
    expect(said[0]).not.toContain('NODALAI_HOME');
    // The key check never ran: it would have said that the database did not answer.
    expect(said[0]).not.toContain('the database did not answer');
  });

  it('register, the start Next.js calls: a refusal is written on stderr and ends the process with exit code 1', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const ended: unknown[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      ended.push(code);
    }) as never);
    const stderr: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(' '));
    });
    privacy.refusal = ANOTHER_OWNER;

    await expect(register()).rejects.toMatchObject({ code: 'PRIVATE_FOLDER_NOT_PRIVATE' });

    expect(ended).toEqual([1]);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/^\[nodal\] PRIVATE_FOLDER_NOT_PRIVATE: /);
    expect(stderr[0]).toMatch(/\n\[nodal\] The dashboard did not start\.$/);
  });
});
