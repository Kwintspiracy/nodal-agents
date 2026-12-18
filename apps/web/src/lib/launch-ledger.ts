// lib/launch-ledger.ts — where this dashboard records the launch links it has
// accepted (packages/auth/src/lib/launch-ledger.ts).
//
// One place, whoever started the dashboard and whatever secret signs its
// links: `launch-claims` under the Nodal folder of its environment
// (NODALAI_HOME, which the CLI always sets; `~/.nodalai` otherwise, which is
// also where Bench Studio reads its config.json). Nothing is declared by the
// launcher, so nothing can be inherited from it. A folder that cannot be
// written to makes every claim reject, and the proxy refuses the link.

import { join } from 'node:path';
import { FileLaunchLedger } from '@nodal-agents/auth';
import { nodalHome } from '@nodal-agents/shared/nodal-home';

/** The folder of the Nodal home where the claims live. */
export const LAUNCH_CLAIMS_DIR = 'launch-claims';

export function launchLedger(env: Readonly<Record<string, string | undefined>>): FileLaunchLedger {
  return new FileLaunchLedger(join(nodalHome(env), LAUNCH_CLAIMS_DIR));
}
