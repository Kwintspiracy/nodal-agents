// nodal-home-guard.ts — no test opens the Nodal folder of the person running it.
//
// POURQUOI (19/12/2026). Le code du produit ouvre le dossier de Nodal par la
// porte de #1217 : il le lit, et peut changer les droits de ce qu'il contient
// (les fichiers secrets, les dossiers de Nodal). Ce dossier se lit dans
// `NODALAI_HOME`, et, quand elle n'est pas posée, c'est `~/.nodalai`, celui de
// la personne. Deux tests qui ne la posaient pas ont ainsi changé, sur une
// machine de développement, les droits de `config.json`, `secrets.key` et de
// six dossiers de la vraie installation (#1295, pendant son écriture).
//
// LA RÈGLE. Chaque fichier de test reçoit SON dossier de Nodal, neuf, dans le
// dossier temporaire, posé dans `NODALAI_HOME` quoi que dise le shell qui a
// lancé vitest (celui d'un développeur qui fait tourner une seconde instance
// la pose sur cette instance), et retiré après le fichier. La base commune de
// vitest (vitest.base.ts) le met en place pour chaque paquet ; un test qui
// porte sur le dossier PAR DÉFAUT le dit : `vi.stubEnv('NODALAI_HOME',
// undefined)`, avec son propre `HOME` / `USERPROFILE`.
//
// CE QUI N'EST PAS COUVERT, par catégorie : ce qui se calcule depuis le dossier
// personnel sans lire `NODALAI_HOME` (le registre des installations,
// `~/.nodalai-instances` ; les campagnes du banc) ; un processus enfant lancé
// avec un environnement reconstruit sans cette variable ; les parcours
// Playwright, qui visent une stack déjà démarrée.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Le début du nom de chaque dossier de Nodal de test. */
export const TEST_NODAL_HOME_PREFIX = 'nodalai-test-home-';

export interface IsolatedNodalHome {
  /** Le dossier, posé dans `NODALAI_HOME`. */
  readonly dir: string;
  /** Le retire. Un dossier qu'on ne peut pas retirer (un fichier encore ouvert) est dit. */
  remove(): void;
}

/** Un dossier de Nodal neuf, dans le dossier temporaire, posé dans `env.NODALAI_HOME`. */
export function isolateNodalHome(env: NodeJS.ProcessEnv = process.env): IsolatedNodalHome {
  const dir = mkdtempSync(join(tmpdir(), TEST_NODAL_HOME_PREFIX));
  env['NODALAI_HOME'] = dir;
  return {
    dir,
    remove: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (err) {
        console.warn(`The test Nodal folder ${dir} could not be removed: ${String(err)}`);
      }
    },
  };
}
