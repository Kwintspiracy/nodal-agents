// posix-shell-question.test.ts — the REAL `/bin/sh` asked how it reads the
// folder of the binaries (#1279).
//
// Before initdb hands the server's path to `/bin/sh -c` inside double quotes,
// Nodal asks that shell to print the path the same way
// (`refuseFolderTheShellRewrites`, postgres-launch.ts) and refuses a name it
// gives back otherwise, or cannot run at all. No pattern decides: the shell
// does. A `$` that starts no expansion is left as it is, and such a folder is
// not refused; a variable, a backquote, a `"`, a backslash before a backslash
// are rewritten or stop the line, and are. A name the shell would not leave
// as it is is refused without being handed to it (`shellWouldRunFrom`); each
// such form but `$[` comes back rewritten when it is handed over anyway.
//
// Nothing but the shell runs: no database, no Node child. Each folder is
// created under a temporary directory, since the question runs in it. Skipped
// on Windows, where the shell asked is `cmd.exe` (the `windows-install-folder-
// refusals` job of CI Windows asks the real one).

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askTheShell, refuseFolderTheShellRewrites } from '../lib/postgres-launch.ts';

const ON_WINDOWS = process.platform === 'win32';
const root = ON_WINDOWS ? '' : mkdtempSync(join(tmpdir(), 'nodal-sh-question-'));
afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

/** A binaries folder under `root`, its parent named `name`. */
function folder(name: string): string {
  const bin = join(root, name, 'bin');
  mkdirSync(bin, { recursive: true });
  return bin;
}

const outcome = (p: Promise<void>): Promise<string> =>
  p.then(
    () => 'passes',
    (e: unknown) => (e instanceof Error ? e.message.split(':')[0]! : String(e)),
  );

describe.skipIf(ON_WINDOWS)(
  'the real /bin/sh decides which folder is refused (skipped on Windows: the shell there is cmd.exe) @cap:installer-et-demarrer/moteur',
  () => {
    it('a `$` that starts no expansion is left as it is: the folder passes', async () => {
      const seen: Record<string, string> = {};
      for (const name of ['nodal$', 'a$ b', 'a$.b']) {
        seen[name] = await outcome(refuseFolderTheShellRewrites(folder(name), process.env));
      }
      expect(seen).toEqual({ nodal$: 'passes', 'a$ b': 'passes', 'a$.b': 'passes' });
    });

    it('a variable, a backquote, a `"`, a backslash before a backslash are rewritten: refused', async () => {
      const seen: Record<string, string> = {};
      for (const name of ['$HOME', 'a`b', 'a"b', 'a\\\\b']) {
        seen[name] = await outcome(refuseFolderTheShellRewrites(folder(name), process.env));
      }
      expect(seen).toEqual({
        $HOME: 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
        'a`b': 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
        'a"b': 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
        'a\\\\b': 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
      });
    });

    it('every form refused before the shell is asked is one the shell rewrites anyway', async () => {
      // `askTheShell` is the question alone, without the check of the name:
      // each form, handed to the real shell, comes back otherwise or stops the
      // line. No name the question accepts is lost to the check, but one
      // holding `$[`, which dash and ash leave as it is (refused at a creation
      // on every POSIX system).
      const forms = {
        substitution: 'a$(echo x)b',
        arithmetic: 'a$((1+1))b',
        backquotes: 'a`echo x`b',
        braces: 'a${HOME}b',
        prompt: 'a${HOME@P}b',
        quote: 'a"b',
        quotesBalanced: 'a"x"b',
        continuation: 'a$\\\n(echo x)b',
      };
      const seen: Record<string, string> = {};
      for (const [label, name] of Object.entries(forms)) {
        seen[label] = await outcome(askTheShell(folder(name), process.env));
      }
      expect(seen).toEqual(
        Object.fromEntries(
          Object.keys(forms).map((k) => [k, 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN']),
        ),
      );
    });

    it('a name holding a form the shell would not leave as it is is refused without being handed to it: witness absent', async () => {
      // The question runs in the folder of the binaries: a witness file there
      // would say the name was handed over.
      const env = { ...process.env, NODAL_SH_QUESTION_VAR: 'a[$(touch witness)]' };
      const names = {
        substitution: 'a$(touch witness)b',
        backquotes: 'a`touch witness`b',
        quoteEnded: 'a"; touch witness; "b',
        prompt: 'a\\044(touch witness)b${BASH_EXECUTION_STRING@P}c',
        brackets: 'a$[NODAL_SH_QUESTION_VAR]b',
        continuation: 'a$\\\n(touch witness)b',
      };
      const seen: Record<string, string> = {};
      for (const [label, name] of Object.entries(names)) {
        const bin = folder(name);
        const said = await outcome(refuseFolderTheShellRewrites(bin, env));
        seen[label] = `${said}, witness ${existsSync(join(bin, 'witness')) ? 'present' : 'absent'}`;
      }
      expect(seen).toEqual(
        Object.fromEntries(
          Object.keys(names).map((k) => [k, 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN, witness absent']),
        ),
      );
    });

    it('a backslash before another letter is left as it is: the folder passes', async () => {
      expect(await outcome(refuseFolderTheShellRewrites(folder('a\\b'), process.env))).toBe(
        'passes',
      );
    });
  },
);
