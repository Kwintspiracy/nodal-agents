// up-private-folder.test.ts — on a disk that cannot keep the state files
// private, `up` stops BEFORE it starts or changes anything.
//
// An install that worked yesterday on such a disk (a Windows drive seen from
// WSL without the `metadata` option) is refused once every state file must be
// private before its first byte. The refusal must come before a service is
// started: never in the middle of an `up` with Postgres already running.
//
// The order is proven without counting calls (invariant #5): the first step
// after the check (`ensureConfigDir`) is replaced by a sentinel that THROWS.
// Refused: the check's own error comes out. Accepted: the sentinel does.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as BinariesModule from '../lib/embedded-postgres-binaries.ts';
import type * as ConfigModule from '../lib/config.ts';
import type * as StateFilesModule from '@nodal-agents/shared/state-files';

const AFTER_THE_CHECK = 'UP_WENT_PAST_THE_PRIVATE_FILES_CHECK';

vi.mock('../lib/embedded-postgres-binaries.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof BinariesModule>();
  return {
    ...actual,
    probeEmbeddedPostgres: vi.fn(async () => ({
      ok: true,
      packageName: '@embedded-postgres/test',
    })),
    hydrateEmbeddedPostgres: vi.fn(async () => ({ created: [], failed: [] })),
    loadPlatformBinaries: vi.fn(async () => null),
  };
});

vi.mock('../lib/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return {
    ...actual,
    readConfig: vi.fn(() => ({
      ports: { web: 3000, runner: 3001, postgres: 25432 },
      workerSecret: 'w'.repeat(64),
      serverActionsKey: 'a'.repeat(43) + '=',
      authSecret: 'b'.repeat(43) + '=',
      postgresPassword: 'p'.repeat(24),
      bind: 'loopback',
    })),
    ensureConfigDir: vi.fn(() => {
      throw new Error(AFTER_THE_CHECK);
    }),
  };
});

const folderCheck = vi.hoisted(() => ({ refuse: false }));

vi.mock('@nodal-agents/shared/state-files', async (importOriginal) => {
  const actual = await importOriginal<typeof StateFilesModule>();
  return {
    ...actual,
    assertFolderKeepsPrivateFiles: vi.fn((dir: string) => {
      if (folderCheck.refuse) {
        throw new actual.StateFileError(
          'STATE_FILE_NOT_PRIVATE',
          dir,
          `The Nodal folder at ${dir} cannot keep its files private to their owner: test.`,
        );
      }
    }),
  };
});

import { runUp } from '../commands/up.ts';
import { StateFileError } from '@nodal-agents/shared/state-files';

beforeEach(() => {
  folderCheck.refuse = false;
});

describe('up checks the Nodal folder can keep its files private, before anything @cap:installer-et-demarrer/moteur', () => {
  it('a folder that cannot: up stops with the check’s refusal, before opening the folder or starting a service', async () => {
    folderCheck.refuse = true;
    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StateFileError);
    expect((err as StateFileError).code).toBe('STATE_FILE_NOT_PRIVATE');
    expect((err as Error).message).not.toContain(AFTER_THE_CHECK);
  });

  it('a folder that can: up carries on past the check', async () => {
    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe(AFTER_THE_CHECK);
  });
});
