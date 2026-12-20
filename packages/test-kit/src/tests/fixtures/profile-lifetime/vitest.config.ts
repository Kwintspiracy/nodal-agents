// Un run vitest MINUSCULE, lancé en sous-processus par profile-guard.test.ts.
// Il fusionne la base commune comme tous les paquets ; ses fichiers sont les
// trois sorts d'un fichier de test : il tourne, tous ses cas sont sautés, ou
// son import lève. Chacun a reçu un profil ; aucun ne doit lui survivre.
// `unremovable.fixture.ts` et `unremovable-skipped.fixture.ts`, joués seuls,
// tiennent un profil dont le retrait échoue.
import { defineConfig, mergeConfig } from 'vitest/config';
import { baseConfig } from '../../../../../../vitest.base.ts';

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      include: (
        process.env['PROFILE_LIFETIME_FILES'] ??
        'ran.fixture.ts,skipped.fixture.ts,broken.fixture.ts'
      ).split(','),
    },
  }),
);
