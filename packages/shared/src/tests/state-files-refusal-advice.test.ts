// state-files-refusal-advice.test.ts — a secret write refused because of its
// folder says the remedy of the refusal's cause (#1217): one cause, one remedy.
// The permission module is the shared stand-in (@nodal-agents/test-kit/
// private-folder-fake): this file is about the message, not the permissions.

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Code =
  | 'PRIVATE_FOLDER_NOT_PRIVATE'
  | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
  | 'PRIVATE_FOLDER_OTHER_OWNER'
  | 'PRIVATE_FOLDER_FILE_ENTRIES';
const privacy = vi.hoisted(() => ({
  refusal: null as string | null,
  code: undefined as Code | undefined,
}));
vi.mock('../private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(await importOriginal(), privacy);
});

const { PRIVATE_FILE_ENTRY_ADVICE, PRIVATE_FOLDER_ADVICE, PRIVATE_FOLDER_OWNER_ADVICE } =
  await import('../private-folder');
const { PRIVATE_FOLDER_ENTRIES_ADVICE, createStateFile, StateFileError } =
  await import('../state-files');

const SECRET = {
  label: 'The test secret',
  parse: (text: string) => text,
  kind: 'single-copy' as const,
  carriesSecret: true,
  recovery: 'Recover it the test way.',
};

/** The refusal of a secret write into a folder the stand-in refuses with `code`. */
function refusalFor(code: Code): InstanceType<typeof StateFileError> {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-advice-'));
  privacy.refusal = 'the reason read';
  privacy.code = code;
  try {
    createStateFile(join(dir, 'secrets.key'), 'SECRET', SECRET);
  } catch (err) {
    expect(err).toBeInstanceOf(StateFileError);
    expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
    return err as InstanceType<typeof StateFileError>;
  } finally {
    privacy.refusal = null;
    privacy.code = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
  throw new Error('the write was not refused');
}

describe('a refused secret write says the remedy of its cause @cap:installer-et-demarrer/moteur', () => {
  it("another owner: the owner's remedy, neither the disk advice nor the entries advice", () => {
    const err = refusalFor('PRIVATE_FOLDER_OTHER_OWNER');
    expect(err.code).toBe('STATE_FILE_NOT_PRIVATE');
    expect(err.message).toContain('the reason read');
    expect(err.message).toContain(PRIVATE_FOLDER_OWNER_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
  });

  it("an entry on a secret file Nodal cannot remove: the file's remedy, no folder advice", () => {
    const err = refusalFor('PRIVATE_FOLDER_FILE_ENTRIES');
    expect(err.message).toContain(PRIVATE_FILE_ENTRY_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_OWNER_ADVICE);
  });

  it('entries set on the folder: the entries advice only', () => {
    const err = refusalFor('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
    expect(err.message).toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_OWNER_ADVICE);
  });

  it('a folder that is not private: the disk advice only', () => {
    const err = refusalFor('PRIVATE_FOLDER_NOT_PRIVATE');
    expect(err.message).toContain(PRIVATE_FOLDER_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_ENTRIES_ADVICE);
    expect(err.message).not.toContain(PRIVATE_FOLDER_OWNER_ADVICE);
  });
});
