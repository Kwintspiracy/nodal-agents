// Un fichier dont tous les cas sont sautés : vitest n'appelle alors aucun de
// ses crochets, `afterAll` des fichiers de setup compris.
import { describe, it } from 'vitest';

describe.skip('every case skipped', () => {
  it('never runs', () => {});
});
