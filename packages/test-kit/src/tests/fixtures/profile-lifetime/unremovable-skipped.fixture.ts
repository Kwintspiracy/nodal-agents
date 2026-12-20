// Un fichier dont tous les cas sont sautés et qui tient un profil dont le
// retrait échoue : aucun de ses crochets ne tourne, le run doit le dire quand même.
import { describe, it } from 'vitest';
import { holdProfile } from '../../../profile-guard';

holdProfile({
  dir: 'unremovable-skipped-profile',
  nodalHome: 'unremovable-skipped-profile/.nodalai',
  tmp: 'unremovable-skipped-profile/tmp',
  remove() {
    throw new Error(
      'TEST_PROFILE_NOT_REMOVED: the test profile unremovable-skipped-profile could not be removed',
    );
  },
});

describe.skip('every case skipped', () => {
  it('never runs', () => {});
});
