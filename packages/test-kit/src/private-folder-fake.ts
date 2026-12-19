// private-folder-fake.ts — the one stand-in for the permission reader and
// writer (@nodal-agents/shared/private-folder), for tests that are NOT about
// permissions: the dashboard's start, its config file, the CLI's start lock,
// `up`, `init`, `reset`, `service` and `renderer` (which make the folder
// private before anything else).
//
// On Windows the real reader is a PowerShell call per opening; on a loaded CI
// Windows runner one took more than 20 s, and a test about the master key
// ended on PRIVATE_FOLDER_TOOL_TIMEOUT (#1217). A unit test fakes its
// boundaries, and this is one. The real reader and writer are proved by their
// own tests, on CI Windows and Linux (packages/shared/src/tests/state-files.test.ts,
// nodal-instances.test.ts, and the permission gate of scripts/permission-gate.mjs).
//
// THE WHOLE MODULE, NEVER A PART OF IT. A fake that replaces one function
// while the product calls another is no fake: the real tool runs, and the test
// stays green on a machine whose temporary folder is private already, proving
// nothing (#1217: `up`'s test replaced `makeFolderPrivate` once `openNodalHome`
// called `makeFoldersPrivate`). So every function the module exports is either
// faked here (`FAKED`), kept because it touches nothing outside the process
// (`KEPT`), or replaced by one that THROWS, naming itself: a function added to
// the module later turns every test using this fake red until it is put in one
// of the two lists (packages/shared/src/tests/private-folder-fake.test.ts
// checks that both lists name what the module exports, no more, no less).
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
import { dirname } from 'node:path';

/**
 * What the fake answers: private (null), or refused with this reason, as a
 * folder that is not private (the default) or with another code.
 */
export interface PrivacyAnswer {
  refusal: string | null;
  code?:
    | 'PRIVATE_FOLDER_NOT_PRIVATE'
    | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
    | 'PRIVATE_FOLDER_TOOL_FAILED'
    | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
    | 'PRIVATE_FOLDER_OTHER_OWNER'
    | 'PRIVATE_FOLDER_FILE_ENTRIES';
}

/** The functions of the module that reach the system: each answers as `PrivacyAnswer` says. */
export const FAKED = [
  'makeFolderPrivate',
  'makeFoldersPrivate',
  'assertPrivateFolder',
  'protectNewSecretFile',
] as const;

/**
 * The functions kept as they are: they read their arguments and nothing else
 * (the plan, the parse of a reading, the rules on a list, a message), or only
 * reset the module's state for a test.
 */
export const KEPT = [
  'PrivateFolderError',
  'isPrivacyRefusal',
  'describePrivacyChange',
  'fileRightsMask',
  'entryLets',
  'privateFolderFault',
  'privateFileFault',
  'windowsReadings',
  'planPrivacy',
  'planFoldersPrivacy',
  '_forgetPrivateFoldersForTests',
  '_setSystemToolTimeoutForTests',
] as const;

/** The parts of the real module the fake uses or replaces. */
interface PrivateFolderModuleLike {
  readonly PrivateFolderError: new (
    code:
      | 'PRIVATE_FOLDER_NOT_PRIVATE'
      | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
      | 'PRIVATE_FOLDER_TOOL_FAILED'
      | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
      | 'PRIVATE_FOLDER_OTHER_OWNER'
      | 'PRIVATE_FOLDER_FILE_ENTRIES',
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
  readonly protectNewSecretFile: (path: string) => void;
}

/**
 * The real module, with everything that reaches the system replaced: a folder
 * is created as the real one would create it, then found private (nothing
 * changed, no reader left, nothing said), or refused with `answer.refusal` as
 * the real one would refuse it; a new secret file's list is "set" by nothing.
 * Any other function the module exports throws when called.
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
  const faked: Pick<PrivateFolderModuleLike, (typeof FAKED)[number]> = {
    makeFolderPrivate: (dir) => {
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
    assertPrivateFolder: (dir) => {
      refuse(dir);
      return [];
    },
    protectNewSecretFile: (path) => {
      refuse(dirname(path));
    },
  };
  const kept: readonly string[] = KEPT;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    if (name in faked) out[name] = faked[name as keyof typeof faked];
    else if (typeof value !== 'function' || kept.includes(name)) out[name] = value;
    else {
      out[name] = (): never => {
        throw new Error(
          `private-folder-fake: ${name} is exported by the permission module and is not faked: ` +
            'put it in FAKED or KEPT (packages/test-kit/src/private-folder-fake.ts)',
        );
      };
    }
  }
  return out as M;
}
