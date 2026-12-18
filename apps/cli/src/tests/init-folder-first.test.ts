// init-folder-first.test.ts — `init` checks the Nodal folder before anything
// else, on every one of its paths (#1217, review pass 4).
//
// It used to read config.json first: with `--non-interactive` on an existing
// config it returned there, the folder never checked; interactive, it asked
// every question (the model's key included) and was refused only at the save.
// Now the folder is made private, or refused, as a step it says, before the
// config is read and before any question; the start lock is still taken around
// the write only.
//
// The permission reader is the shared stand-in (test-kit): "private" unless a
// test sets a refusal. A question asked is a sentinel error, so a refusal that
// comes after a question cannot pass for one that comes before.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const paths = await vi.hoisted(async () => {
  // The Nodal folder and the user's home of this file: never the person's own
  // (config.ts reads NODALAI_HOME once, at load).
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-init-folder-'));
  const home = join(root, 'nodal home');
  process.env['NODALAI_HOME'] = home;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  return { root, home };
});

const ASKED = 'A_QUESTION_WAS_ASKED';
const privacy = vi.hoisted(() => ({ refusal: null as string | null }));

vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(
    await importOriginal<typeof import('@nodal-agents/shared/private-folder')>(),
    privacy,
  );
});

vi.mock('prompts', () => ({
  default: async () => {
    throw new Error(ASKED);
  },
}));

import { runInit } from '../commands/init.ts';
import { _forgetSaidCheckingForTests } from '../lib/start-lock.ts';

const configFile = (): string => `${paths.home}/config.json`;

const EXISTING = JSON.stringify(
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
  privacy.refusal = null;
  rmSync(paths.home, { recursive: true, force: true });
  mkdirSync(paths.home, { recursive: true });
});
afterAll(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

/** What `init` wrote on the real stdout, and how it ended. */
async function run(options: Parameters<typeof runInit>[0]): Promise<{ out: string; err: unknown }> {
  let out = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  try {
    const err = await runInit(options).then(
      () => null,
      (e: unknown) => e,
    );
    return { out, err };
  } finally {
    spy.mockRestore();
  }
}

const LINE = (): string => `Checking that the Nodal folder ${paths.home} is private…`;

function expectTheFolderRefusal(err: unknown): void {
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).not.toBe(ASKED);
  expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
  expect((err as Error).message).toContain(`The folder ${paths.home} is not private`);
  expect((err as Error).message).toContain('its owner is another account');
}

describe('init checks the Nodal folder first, on every path @cap:installer-et-demarrer/moteur', () => {
  it('--non-interactive on an existing config, a folder that cannot be private: refused, said first, the config byte for byte', async () => {
    writeFileSync(configFile(), EXISTING);
    privacy.refusal = 'its owner is another account';
    const { out, err } = await run({ nonInteractive: true });
    expectTheFolderRefusal(err);
    expect(out).toContain(LINE());
    expect(readFileSync(configFile(), 'utf-8')).toBe(EXISTING);
  });

  it('interactive on an existing config: refused before the first question', async () => {
    writeFileSync(configFile(), EXISTING);
    privacy.refusal = 'its owner is another account';
    const { out, err } = await run({});
    expectTheFolderRefusal(err);
    expect(out).toContain(LINE());
    expect(readFileSync(configFile(), 'utf-8')).toBe(EXISTING);
  });

  // Before the config is READ, not only before the first question: an
  // unreadable config.json in a refused folder gives the folder's refusal,
  // never the reader's error (a check placed between the reading and the
  // questions would let the reader speak first).
  it.each([
    ['interactive', {}],
    ['--non-interactive', { nonInteractive: true }],
  ] as const)(
    '%s on an unreadable config in a folder that cannot be private: the folder refusal, not the reader',
    async (_mode, options) => {
      const unreadable = '{ this is not json';
      writeFileSync(configFile(), unreadable);
      privacy.refusal = 'its owner is another account';
      const { out, err } = await run(options);
      expectTheFolderRefusal(err);
      expect((err as Error).message).not.toContain('config.json');
      expect(out).toContain(LINE());
      expect(readFileSync(configFile(), 'utf-8')).toBe(unreadable);
    },
  );

  it('interactive on a new install: refused before the first question, nothing written', async () => {
    privacy.refusal = 'its owner is another account';
    const { err } = await run({});
    expectTheFolderRefusal(err);
    expect(existsSync(configFile())).toBe(false);
  });

  it('--non-interactive on an existing config in a private folder: returned as it is, the step said once', async () => {
    writeFileSync(configFile(), EXISTING);
    const { out, err } = await run({ nonInteractive: true });
    expect(err).toBeNull();
    expect(out.split(LINE()).length - 1).toBe(1);
    expect(readFileSync(configFile(), 'utf-8')).toBe(EXISTING);
  });

  it('--non-interactive --force on an existing config: the step said once, though the lock checks the folder again', async () => {
    writeFileSync(configFile(), EXISTING);
    const { out, err } = await run({ nonInteractive: true, force: true });
    expect(err).toBeNull();
    expect(out.split(LINE()).length - 1).toBe(1);
    const written = JSON.parse(readFileSync(configFile(), 'utf-8')) as Record<string, unknown>;
    expect(written['bind']).toBe('lan');
    expect(written['workerSecret']).toBe('w'.repeat(64));
  });
});
