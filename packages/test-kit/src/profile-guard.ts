// profile-guard.ts — no test reaches the profile of the person running it.
//
// POURQUOI (19/12/2026). Le code du produit ouvre le dossier de Nodal par la
// porte de #1217 : il le lit, et peut changer les droits de ce qu'il contient
// (les fichiers secrets, les dossiers de Nodal). Ce dossier se lit dans
// `NODALAI_HOME`, et, quand elle n'est pas posée, c'est `~/.nodalai`, celui de
// la personne. Deux tests qui ne la posaient pas ont ainsi changé, sur une
// machine de développement, les droits de `config.json`, `secrets.key` et de
// six dossiers de la vraie installation (#1295, pendant son écriture). Et le
// dossier de Nodal n'est pas le seul état que le code calcule depuis le
// profil : le registre des installations (`~/.nodalai-instances`), les
// campagnes et clés du banc, le service du CLI, le fichier de Claude Desktop
// (sous `APPDATA`, sous Windows), `~/.codex`.
//
// LA RÈGLE. Chaque fichier de test tourne dans SON profil, neuf, dans le
// dossier temporaire : `USERPROFILE` et `HOME` le désignent (c'est là que
// `os.homedir()` lit), `APPDATA` sous Windows y pointe aussi, et `NODALAI_HOME`
// y désigne `.nodalai`, quoi que dise le shell qui a lancé vitest (celui d'un
// développeur qui fait tourner une seconde instance la pose sur cette
// instance). Le profil est retiré après le fichier. La base commune de vitest
// (vitest.base.ts) le met en place pour chaque paquet ; un test qui porte sur
// le dossier PAR DÉFAUT le dit : `vi.stubEnv('NODALAI_HOME', undefined)`, et
// ce dossier par défaut est alors celui du profil factice.
//
// LA SEULE LECTURE DU VRAI PROFIL : les ports de l'installation, lus par la
// base dans le processus principal avant tout test, et passés en numéros
// (installed-ports.ts).
//
// CE QUI N'EST PAS COUVERT : `LOCALAPPDATA` reste celui de la personne (les
// caches de npm, de Playwright et de pnpm y vivent, et des enfants comme `npx`
// en ont besoin) ; un processus enfant lancé avec un environnement reconstruit
// sans ces variables ; les parcours Playwright, qui visent une stack déjà
// démarrée ; le processus principal de vitest et ses `globalSetup`, qui
// tournent avant le premier fichier.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Le début du nom de chaque profil de test. */
export const TEST_PROFILE_PREFIX = 'nodalai-test-profile-';

export interface IsolatedProfile {
  /** Le profil, posé dans `USERPROFILE` et `HOME`. */
  readonly dir: string;
  /** Son dossier de Nodal, `<profil>/.nodalai`, posé dans `NODALAI_HOME`. */
  readonly nodalHome: string;
  /**
   * Le retire. Un profil qu'on ne peut pas retirer est un ÉCHEC du fichier
   * (TEST_PROFILE_NOT_REMOVED) : c'est presque toujours un processus que le
   * fichier a lancé et n'a pas arrêté, qui tient un fichier du profil. Un test
   * arrête ce qu'il démarre ; un avertissement laisserait passer le suivant.
   */
  remove(): void;
}

type Remove = (dir: string) => void;

const removeTree: Remove = (dir) =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Un profil neuf, dans le dossier temporaire, posé dans `env`. */
export function isolateProfile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  removeDir: Remove = removeTree,
): IsolatedProfile {
  const dir = mkdtempSync(join(tmpdir(), TEST_PROFILE_PREFIX));
  const nodalHome = join(dir, '.nodalai');
  mkdirSync(nodalHome);
  env['USERPROFILE'] = dir;
  env['HOME'] = dir;
  if (platform === 'win32') env['APPDATA'] = join(dir, 'AppData', 'Roaming');
  env['NODALAI_HOME'] = nodalHome;
  return {
    dir,
    nodalHome,
    remove: () => {
      try {
        removeDir(dir);
      } catch (err) {
        throw new Error(
          `TEST_PROFILE_NOT_REMOVED: the test profile ${dir} could not be removed (${String(err)}). ` +
            'Something this test file started still holds a file in it: a test stops what it starts.',
          { cause: err },
        );
      }
    },
  };
}
