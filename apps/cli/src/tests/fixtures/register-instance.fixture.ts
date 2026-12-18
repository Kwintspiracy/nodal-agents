// register-instance.fixture.ts — registers the instance its environment names
// (NODALAI_HOME, under the user profile USERPROFILE/HOME) `times` times in a
// row, as fast as it can. Prints `OK` when every registration returned, or the
// first error.
//
// argv: <times>

import { registerNodalInstance } from '@nodal-agents/shared/nodal-instances';

const times = Number(process.argv[2] ?? '1');
try {
  for (let i = 0; i < times; i++) registerNodalInstance();
  process.stdout.write('OK\n');
} catch (err) {
  process.stdout.write(`FAILED ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
