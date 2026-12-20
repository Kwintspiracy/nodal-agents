// Un run vitest MINUSCULE, lancé en sous-processus par real-postgres-ports.test.ts.
// Il fusionne la base commune comme tous les paquets, et son `globalSetup`
// tourne, comme celui des projets `.pg`, dans le processus PRINCIPAL : il dit ce
// que ce processus a reçu de la base.
import { defineConfig, mergeConfig } from 'vitest/config';
import { baseConfig } from '../../../../../../vitest.base.ts';

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      include: ['seen.fixture.ts'],
      globalSetup: ['./global-setup.ts'],
    },
  }),
);
