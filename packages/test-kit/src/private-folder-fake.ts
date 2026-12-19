// private-folder-fake.ts — the one stand-in for the permission reader
// (@nodal-agents/shared/private-folder), for tests that are NOT about
// permissions: the dashboard's start, its config file, the CLI's start lock
// and `reset` (which make the folder private before reading the lock).
//
// On Windows the real reader is a PowerShell call per folder; on a loaded CI
// Windows runner one took more than 20 s, and a test about the master key
// ended on PRIVATE_FOLDER_TOOL_TIMEOUT (#1217). A unit test fakes its
// boundaries, and this is one. The real reader is proved by its own tests,
// on CI Windows and Linux: a private folder, a folder others can open, a
// folder of another account (elevated), a tool that is not there, a tool past
// its bound (packages/shared/src/tests/state-files.test.ts and
// nodal-instances.test.ts), and at the start of `up`
// (apps/cli/src/tests/up-home-not-private.test.ts).
//
// A test whose property depends on the answer must not use it with the
// answer that makes it pass: it says "private" only when `refusal` is null,
// and the test that needs a refusal sets one.
//
// Use (vi.mock factories are hoisted; the state is too):
//
//   const privacy = vi.hoisted(() => ({ refusal: null as string | null }));
//   vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
//     const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
//     return privateFolderAnswering(await importOriginal(), privacy);
//   });

import { mkdirSync } from 'node:fs';

/**
 * What the fake answers: private (null), or refused with this reason, as a
 * folder that is not private (the default) or as a tool past its bound.
 */
export interface PrivacyAnswer {
  refusal: string | null;
  code?:
    | 'PRIVATE_FOLDER_NOT_PRIVATE'
    | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
    | 'PRIVATE_FOLDER_TOOL_FAILED'
    | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES';
}

/** The parts of the real module the fake replaces, and the error it throws. */
interface PrivateFolderModuleLike {
  readonly PrivateFolderError: new (
    code:
      | 'PRIVATE_FOLDER_NOT_PRIVATE'
      | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
      | 'PRIVATE_FOLDER_TOOL_FAILED'
      | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
    folder: string,
    reason: string,
  ) => Error;
  readonly makeFolderPrivate: (
    dir: string,
    files?: readonly string[],
  ) => { readonly changes: readonly unknown[]; readonly readers: readonly unknown[] };
  readonly makeFoldersPrivate: (
    folders: readonly {
      readonly dir: string;
      readonly files?: readonly string[];
      readonly folder?: 'change' | 'check';
    }[],
  ) => { readonly changes: readonly unknown[]; readonly readers: readonly unknown[] };
  readonly assertPrivateFolder: (dir: string, files?: readonly string[]) => readonly unknown[];
}

/**
 * The real module, with its reader replaced: the folder is created as the
 * real one would create it, then found private (nothing changed, no reader
 * left, nothing said), or refused with `answer.refusal` as the real reader would refuse it.
 */
export function privateFolderAnswering<M extends PrivateFolderModuleLike>(
  actual: M,
  answer: PrivacyAnswer,
): M {
  const refuse = (dir: string): void => {
    if (answer.refusal !== null) {
      throw new actual.PrivateFolderError(
        answer.code ?? 'PRIVATE_FOLDER_NOT_PRIVATE',
        dir,
        answer.refusal,
      );
    }
  };
  return {
    ...actual,
    makeFolderPrivate: (dir: string) => {
      mkdirSync(dir, { recursive: true });
      refuse(dir);
      return { changes: [], readers: [] };
    },
    // The real one reads all its folders at once: the first is the one named.
    makeFoldersPrivate: (folders) => {
      for (const f of folders) {
        if ((f.folder ?? 'change') === 'change') mkdirSync(f.dir, { recursive: true });
      }
      if (folders[0] !== undefined) refuse(folders[0].dir);
      return { changes: [], readers: [] };
    },
    assertPrivateFolder: (dir: string) => {
      refuse(dir);
      return [];
    },
  };
}
