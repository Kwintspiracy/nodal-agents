// Ce que le processus principal de vitest a reçu de la base, dit sur une ligne.
import { INSTALLED_PORTS_ENV } from '../../../installed-ports';
import { SHARED_TMPDIR_ENV } from '../../../shared-tmpdir';
import { TEST_RUN_DIR_ENV } from '../../../test-run-dir';

export default function setup(): void {
  console.log(
    `BASE_RUN_VALUES ${JSON.stringify({
      ports: process.env[INSTALLED_PORTS_ENV] ?? null,
      shared: process.env[SHARED_TMPDIR_ENV] ?? null,
      run: process.env[TEST_RUN_DIR_ENV] ?? null,
    })}`,
  );
}
