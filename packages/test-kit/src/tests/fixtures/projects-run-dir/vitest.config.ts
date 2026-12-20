// Un run vitest à DEUX projets, lancé en sous-processus par profile-guard.test.ts,
// comme les configurations à projets du runner et de db : chaque projet hérite
// de la base (`extends: true`), donc de son globalSetup, et chacun crée un
// dossier de run. Le dernier posé gagne : un worker d'un projet peut créer son
// profil dans le dossier de l'autre. Le fichier lent prouve qu'aucun dossier
// n'est retiré avant que TOUS les projets aient fini.
import { defineConfig, mergeConfig } from 'vitest/config';
import { baseConfig } from '../../../../../../vitest.base.ts';

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      projects: [
        { extends: true, test: { name: 'slow', include: ['slow.fixture.ts'] } },
        { extends: true, test: { name: 'fast', include: ['fast.fixture.ts'] } },
      ],
    },
  }),
);
