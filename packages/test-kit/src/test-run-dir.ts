// test-run-dir.ts — the folder of ONE vitest run, where its test files'
// profiles live (profile-guard.ts).
//
// POURQUOI (mesure du 20/12/2026). Chaque fichier retire son profil quand il a
// fini (profile-runner.ts). Un worker TUÉ de l'extérieur (un SIGKILL, un
// `taskkill /F`, un plantage du processus) ne finit rien : aucune ligne de
// JavaScript ne tourne plus dans le processus qu'on tue, et son profil restait
// dans le dossier temporaire du passage (cinq par lot dans la mesure, ceux des
// workers que vitest-worker-exit.test.ts tue exprès). Le processus PRINCIPAL de
// vitest, lui, survit à ses workers : c'est lui qui retire ce qu'ils n'ont pas
// pu retirer.
//
// LA RÈGLE. Le `globalSetup` de la base (setup-test-run.ts) crée, dans le
// dossier temporaire du passage (shared-tmpdir.ts), un dossier à ce run, le
// pose dans NODAL_TEST_RUN_DIR, que les workers héritent, et le retire à la fin
// du run avec tout ce qu'il contient. Chaque profil y est créé. Un vitest lancé
// par un test est un run à lui : son propre `globalSetup` lui crée son dossier,
// quoi que dise l'environnement hérité.
//
// CE QUI N'EST PAS COUVERT : un processus principal tué de force laisse son
// dossier de run, comme il laisse ses clusters (cluster-registry.ts).

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sharedTmpdir } from './shared-tmpdir';

/** The variable the run's folder is passed to the workers in. */
export const TEST_RUN_DIR_ENV = 'NODAL_TEST_RUN_DIR';

/** The start of each run folder's name. */
export const TEST_RUN_PREFIX = 'nodalai-test-run-';

/** The folder of the current run. Unset is an error: the base's globalSetup sets it. */
export function testRunDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env[TEST_RUN_DIR_ENV];
  if (!dir) {
    throw new Error(
      `TEST_RUN_DIR_UNSET: ${TEST_RUN_DIR_ENV} is not set. The base of every vitest config ` +
        '(vitest.base.ts) sets it in its globalSetup; a config that does not merge that base has no run folder.',
    );
  }
  return dir;
}

export interface TestRun {
  readonly dir: string;
  /**
   * Removes the run folder and everything in it. Returns the entries still in
   * it, which only a worker that never finished leaves. Throws
   * TEST_RUN_NOT_REMOVED when the folder cannot be removed.
   */
  close(): string[];
}

type Remove = (dir: string) => void;

const removeTree: Remove = (dir) =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Opens a run folder in the run's temporary directory and sets it in `env`. */
export function openTestRun(
  env: NodeJS.ProcessEnv = process.env,
  removeDir: Remove = removeTree,
): TestRun {
  const dir = mkdtempSync(join(sharedTmpdir(env), TEST_RUN_PREFIX));
  env[TEST_RUN_DIR_ENV] = dir;
  return {
    dir,
    close: () => {
      const left = readdirSync(dir);
      try {
        removeDir(dir);
      } catch (err) {
        throw new Error(
          `TEST_RUN_NOT_REMOVED: the test run folder ${dir} could not be removed (${String(err)}). ` +
            'A process of this run still holds a file in it.',
          { cause: err },
        );
      }
      return left;
    },
  };
}
