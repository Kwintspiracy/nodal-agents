// reset-folder-first.test.ts — `reset` checks the Nodal folder before it asks
// its question, and before it stops or deletes anything (#1217, review pass 5).
//
// It used to ask "This will delete ALL Nodal-Agents data…" first, and check the
// folder only at the start lock, after the answer. The check now comes first,
// as in `init` and `up`.
//
// The permission reader is the shared stand-in (test-kit): "private" unless a
// test sets a refusal. The question is answered by a stand-in that records it
// was asked; `down` and the disk are the parameters `runReset` takes, and they
// leave a mark when reached. What is asserted is the state of those effects.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const paths = await vi.hoisted(async () => {
  // The Nodal folder of this file: never the person's own (config.ts reads
  // NODALAI_HOME once, at load).
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-reset-folder-'));
  const home = join(root, 'nodal home');
  process.env['NODALAI_HOME'] = home;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  return { root, home };
});

const privacy = vi.hoisted(() => ({ refusal: null as string | null }));
const question = vi.hoisted(() => ({
  asked: [] as { message: string; afterTheStep: boolean }[],
  answer: false,
}));
/** What `reset` wrote on stdout so far: the question's stand-in looks at it. */
const io = vi.hoisted(() => ({ out: '' }));

vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(
    await importOriginal<typeof import('@nodal-agents/shared/private-folder')>(),
    privacy,
  );
});

vi.mock('prompts', () => ({
  default: async (q: { message: string }) => {
    question.asked.push({
      message: String(q.message),
      afterTheStep: io.out.includes('Checking that the Nodal folder'),
    });
    return { confirm: question.answer };
  },
}));

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runReset, type ResetDisk } from '../commands/reset.ts';
import { _forgetSaidCheckingForTests } from '../lib/start-lock.ts';

const marks = (): { down: boolean; renamed: boolean; removed: boolean; unregistered: boolean } => ({
  down: existsSync(join(paths.root, 'down-ran')),
  renamed: existsSync(join(paths.root, 'renamed')),
  removed: existsSync(join(paths.root, 'removed')),
  unregistered: existsSync(join(paths.root, 'unregistered')),
});

/** `down` and the disk, each leaving a file beside the Nodal folder when reached. */
const down = async (): Promise<{ unstopped: [] }> => {
  writeFileSync(join(paths.root, 'down-ran'), '');
  return { unstopped: [] };
};
const disk: ResetDisk = {
  rename: () => writeFileSync(join(paths.root, 'renamed'), ''),
  findHolders: () => [],
  remove: () => writeFileSync(join(paths.root, 'removed'), ''),
  unregister: () => writeFileSync(join(paths.root, 'unregistered'), ''),
};

const CONFIG = '{"kept":true}';
const LINE = (): string => `Checking that the Nodal folder ${paths.home} is private…`;

beforeEach(() => {
  _forgetSaidCheckingForTests();
  privacy.refusal = null;
  question.asked = [];
  question.answer = false;
  for (const f of ['down-ran', 'renamed', 'removed', 'unregistered']) {
    rmSync(join(paths.root, f), { force: true });
  }
  rmSync(paths.home, { recursive: true, force: true });
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(join(paths.home, 'config.json'), CONFIG);
});
afterAll(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

/** What `reset` wrote on the real stdout, and how it ended. */
async function run(options: { yes?: boolean }): Promise<{ out: string; err: unknown }> {
  io.out = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    io.out += String(chunk);
    return true;
  });
  try {
    const err = await runReset(options, down, disk).then(
      () => null,
      (e: unknown) => e,
    );
    return { out: io.out, err };
  } finally {
    spy.mockRestore();
  }
}

describe('reset checks the Nodal folder before its question @cap:installer-et-demarrer/moteur', () => {
  it.each([
    ['interactive', {}],
    ['--yes', { yes: true }],
  ] as const)(
    '%s, a folder that cannot be private: the folder refusal, no question asked, nothing stopped or deleted',
    async (_mode, options) => {
      privacy.refusal = 'its owner is another account';
      const { out, err } = await run(options);
      expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
      expect((err as Error).message).toContain(`The folder ${paths.home} is not private`);
      expect(out).toContain(LINE());
      expect(question.asked).toEqual([]);
      expect(marks()).toEqual({ down: false, renamed: false, removed: false, unregistered: false });
      expect(readFileSync(join(paths.home, 'config.json'), 'utf-8')).toBe(CONFIG);
    },
  );

  it('interactive, a private folder: the step said once, then the question; answered no, nothing stopped or deleted', async () => {
    const { out, err } = await run({});
    expect(err).toBeNull();
    expect(out.split(LINE()).length - 1).toBe(1);
    expect(question.asked).toHaveLength(1);
    expect(question.asked[0]!.message).toContain(
      `This will delete ALL Nodal-Agents data at ${paths.home}`,
    );
    expect(question.asked[0]!.afterTheStep).toBe(true);
    expect(marks()).toEqual({ down: false, renamed: false, removed: false, unregistered: false });
    expect(readFileSync(join(paths.home, 'config.json'), 'utf-8')).toBe(CONFIG);
  });

  it('interactive, a private folder, answered yes: the step said once though the lock checks again, then stopped and set aside', async () => {
    question.answer = true;
    const { out, err } = await run({});
    expect(err).toBeNull();
    expect(out.split(LINE()).length - 1).toBe(1);
    expect(question.asked.map((q) => q.afterTheStep)).toEqual([true]);
    expect(marks()).toEqual({ down: true, renamed: true, removed: true, unregistered: true });
  });
});
