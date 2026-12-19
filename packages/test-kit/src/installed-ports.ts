// installed-ports.ts — the ports the person's Nodal installation uses, which no
// test cluster may take.
//
// Les ports que l'INSTALLATION locale utilise, lus dans `~/.nodalai/config.json`.
//
// Un cluster de test ne doit jamais en prendre un (issue #130) : un survivant
// assis sur le port Postgres du poste de travail est un ÉTRANGER pour
// `nodal-agents up` — sa preuve de propriété passe par le data dir de
// l'installation, pas par le port — et `up` refuse alors de démarrer, comme il
// doit. La réparation n'est donc PAS d'apprendre à `up` à reconnaître un
// cluster de test : le module `orphans.ts` d'apps/cli existe précisément parce
// qu'une table de processus ne peut pas dire à qui appartient un cluster, et
// cette leçon a coûté une base de données vivante le 14/09. Elle est de rendre
// la collision IMPOSSIBLE.
//
// QUI LIT LE FICHIER. Un fichier de test tourne dans un profil factice
// (profile-guard.ts) : il ne voit pas le dossier de la personne. La lecture se
// fait donc UNE fois, dans le processus principal de vitest, quand la base
// commune (vitest.base.ts) est chargée, avant tout profil factice ; seuls les
// NUMÉROS passent aux fichiers de test, par `INSTALLED_PORTS_ENV`. Aucun test ne
// reçoit le chemin du profil de la personne.
//
// Aucun secret n'est lu : seulement les numéros de port. Une configuration
// absente ou illisible rend la liste vide — il n'y a alors pas d'installation
// à protéger. L'installation du dossier PAR DÉFAUT seulement, pas celle que
// `NODALAI_HOME` désignerait : test-kit ne peut pas dépendre de
// `@nodal-agents/shared` (qui calcule ce dossier), shared dépendant de
// test-kit pour ses propres tests. Les ports tirés ici (`test-ports.ts`) sont
// au-dessus de ceux du produit.

import { readFileSync } from 'node:fs';

/** Where the base config hands the installation's ports to the test files: `3000,3001,25444`. */
export const INSTALLED_PORTS_ENV = 'NODAL_TEST_INSTALLED_PORTS';

/** The ports written in the Nodal config at `configPath`; empty when it is absent or unreadable. */
export function portsInConfig(configPath: string): number[] {
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf-8')) as unknown;
    const ports = (cfg as { ports?: unknown })?.ports;
    if (ports === null || typeof ports !== 'object') return [];
    return Object.values(ports as Record<string, unknown>).filter(
      (v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0,
    );
  } catch {
    return [];
  }
}

/**
 * The installation's ports, as the base config read them before any test
 * ran. Throws when they were not handed over: a config that does not merge
 * the base would otherwise reserve nothing, in silence (invariant #4).
 */
export function installedPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env[INSTALLED_PORTS_ENV];
  if (raw === undefined) {
    throw new Error(
      `${INSTALLED_PORTS_ENV} is not set: the installation's ports are read by vitest.base.ts, ` +
        'and this config does not pass them on. Merge baseConfig first.',
    );
  }
  return raw === '' ? [] : raw.split(',').map(Number);
}
