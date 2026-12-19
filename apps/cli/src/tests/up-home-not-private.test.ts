// up-home-not-private.test.ts — `up` refuses a Nodal folder that cannot be
// private BEFORE it starts or writes anything (#1217, review pass 3).
//
// Codex's three paths, each of which writes a secret on an ordinary start: a
// first run writes the config, an older config is completed, and a config
// without its own database password gets one after Postgres has started. On a
// folder that cannot be private, the previous form announced "Nodal runs from
// it" and then failed on one of those writes, sometimes after Postgres was up.
// Now the folder is opened first, and its refusal is the only thing that
// happens: the config is left byte for byte, no key is created, nothing is
// started.
//
// What cannot be private here is given by the reader of permissions (mocked:
// another account's folder cannot be made without elevation, and a disk that
// keeps no permissions cannot be mounted by a test). If the refusal moved
// after the start, `decideStartFromProbes` (the first step that looks for a
// running stack) answers with a sentinel instead of probing anything.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type * as BinariesModule from '../lib/embedded-postgres-binaries.ts';
import type * as PrivateFolderModule from '@nodal-agents/shared/private-folder';

const paths = await vi.hoisted(async () => {
  // The Nodal folder and the user's home of this file: never the person's own
  // (config.ts reads NODALAI_HOME once, at load; the instance registry lives
  // under the user's home).
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-up-private-'));
  const home = join(root, 'nodal home');
  process.env['NODALAI_HOME'] = home;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  return { root, home };
});

const STARTED = 'UP_WENT_ON_TO_LOOK_FOR_A_RUNNING_STACK';

vi.mock('../lib/embedded-postgres-binaries.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof BinariesModule>();
  return {
    ...actual,
    probeEmbeddedPostgres: vi.fn(async () => ({ ok: true, packageName: 'test' })),
    hydrateEmbeddedPostgres: vi.fn(),
    loadPlatformBinaries: vi.fn(async () => null),
  };
});

vi.mock('../lib/already-running.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/already-running.ts')>();
  return {
    ...actual,
    decideStartFromProbes: vi.fn(async () => {
      throw new Error(STARTED);
    }),
  };
});

// The one fake of the permission module (test-kit): it replaces the whole
// module, so no real reader runs whatever function the opening calls.
const privacy = vi.hoisted(() => ({
  refusal:
    'its owner is S-1-5-21-1-2-3-1002, another account, which could change who may open it; nothing was changed',
  code: 'PRIVATE_FOLDER_OTHER_OWNER' as const,
}));
vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(await importOriginal<typeof PrivateFolderModule>(), privacy);
});

import { runUp } from '../commands/up.ts';
import { _forgetSaidCheckingForTests } from '../lib/start-lock.ts';

const configFile = (): string => `${paths.home}/config.json`;

/** A config written by an earlier version: no serverActionsKey, no authSecret, no own database password. */
const OLDER_CONFIG = JSON.stringify(
  {
    ports: { web: 3000, runner: 3001, postgres: 25432 },
    workerSecret: 'w'.repeat(64),
    bind: 'loopback',
  },
  null,
  2,
);

beforeEach(() => {
  _forgetSaidCheckingForTests();
  rmSync(paths.home, { recursive: true, force: true });
  mkdirSync(paths.home, { recursive: true });
});
afterAll(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

/** What `up` wrote on the real stdout before it ended, in the last `refusal()`. */
let stdout = '';

async function refusal(): Promise<Error & { code?: string }> {
  stdout = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  let err: unknown;
  try {
    err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );
  } finally {
    spy.mockRestore();
  }
  expect(err).toBeInstanceOf(Error);
  return err as Error & { code?: string };
}

function expectTheRefusal(err: Error & { code?: string }): void {
  expect(err.message).not.toBe(STARTED);
  expect(err.code).toBe('PRIVATE_FOLDER_OTHER_OWNER');
  expect(err.message).toContain(`The folder ${paths.home} is not private`);
  expect(err.message).toContain('its owner is S-1-5-21-1-2-3-1002');
  expect(err.message).toContain('Nodal did not start');
  // Its owner follows the folder: the way out is the owner, never a move.
  expect(err.message).toContain('Make the account running Nodal the owner of the path named above');
  expect(err.message).not.toContain('NODALAI_HOME');
}

describe('up refuses a Nodal folder that cannot be private, before starting or writing anything @cap:installer-et-demarrer/moteur', () => {
  it('a first run: no config is written, no key created', async () => {
    expectTheRefusal(await refusal());
    expect(readdirSync(paths.home)).toEqual([]);
  });

  // The check is a step `up` says as it begins it: on Windows a PowerShell
  // call bounded at 120 s, where `up` waited for nothing before #1217.
  it('says that it checks the folder before the refusal comes', async () => {
    expectTheRefusal(await refusal());
    expect(stdout).toContain(`Checking that the Nodal folder ${paths.home} is private…`);
  });

  it('an older config to complete: left byte for byte', async () => {
    writeFileSync(configFile(), OLDER_CONFIG);
    expectTheRefusal(await refusal());
    expect(readFileSync(configFile(), 'utf-8')).toBe(OLDER_CONFIG);
    expect(readdirSync(paths.home)).toEqual(['config.json']);
  });

  it('a config waiting for its own database password: left as it is, and nothing started', async () => {
    const waiting = JSON.stringify({
      ports: { web: 3000, runner: 3001, postgres: 25432 },
      workerSecret: 'w'.repeat(64),
      serverActionsKey: Buffer.alloc(32, 1).toString('base64'),
      authSecret: Buffer.alloc(32, 2).toString('base64'),
      bind: 'loopback',
    });
    writeFileSync(configFile(), waiting);
    expectTheRefusal(await refusal());
    expect(readFileSync(configFile(), 'utf-8')).toBe(waiting);
    expect(existsSync(`${paths.home}/pg-data`)).toBe(false);
  });

  // Nothing in the folder is read before it is known to be private, the start
  // lock included: a lock in a folder other accounts can write may have been
  // put there by one of them, and the person would read a lock error instead
  // of the real cause. A lock that says nothing readable is the one a
  // start would refuse on its own (START_LOCK_UNREADABLE), so it shows which
  // of the two is read first.
  it('a lock already in the folder: the folder is refused, the lock is neither read nor touched', async () => {
    writeFileSync(`${paths.home}/start.lock`, '{"pid":');
    const err = await refusal();
    expectTheRefusal(err);
    expect(err.message).not.toContain('START_LOCK');
    expect(readFileSync(`${paths.home}/start.lock`, 'utf-8')).toBe('{"pid":');
    expect(readdirSync(paths.home)).toEqual(['start.lock']);
  });
});
