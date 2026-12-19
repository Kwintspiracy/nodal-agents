// lib/launch-ledger.ts — where this dashboard records the launch links it has
// accepted (packages/auth/src/lib/launch-ledger.ts).
//
// One place, whoever started the dashboard and whatever secret signs its
// links: `launch-claims` under the Nodal folder of its environment
// (NODALAI_HOME, which the CLI always sets; `~/.nodalai` otherwise, which is
// also where Bench Studio reads its config.json). Nothing is declared by the
// launcher, so nothing can be inherited from it. A folder that cannot be
// written to makes every claim reject, and the proxy refuses the link.

import { FileLaunchLedger } from '@nodal-agents/auth';
import { nodalHomeFolder } from '@nodal-agents/shared/nodal-instances';

export function launchLedger(env: Readonly<Record<string, string | undefined>>): FileLaunchLedger {
  // A folder of the Nodal home's registry, made with its own list (#1295).
  return new FileLaunchLedger(nodalHomeFolder('launch-claims', env));
}
