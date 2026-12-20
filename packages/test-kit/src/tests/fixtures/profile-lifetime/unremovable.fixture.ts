// Un fichier qui tient un profil dont le retrait échoue, comme quand un
// processus lancé par le fichier y tient encore un fichier : le run doit le dire.
import { it } from 'vitest';
import { holdProfile } from '../../../profile-guard';

holdProfile({
  dir: 'unremovable-profile',
  nodalHome: 'unremovable-profile/.nodalai',
  tmp: 'unremovable-profile/tmp',
  remove() {
    throw new Error(
      'TEST_PROFILE_NOT_REMOVED: the test profile unremovable-profile could not be removed',
    );
  },
});

it('runs', () => {});
