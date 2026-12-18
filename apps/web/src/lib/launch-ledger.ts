// lib/launch-ledger.ts — where this dashboard records the launch links it has
// accepted (packages/auth/src/lib/launch-ledger.ts).
//
// Chosen by where the secret that signs the links comes from, in this one
// place, read once per process:
//
//   the install's secret   the default: the CLI hands the dashboard the
//                          `workerSecret` of config.json, which outlives every
//                          process. Claims live under the install's home
//                          (NODALAI_HOME, which the CLI always sets), shared by
//                          every dashboard process of that install and kept
//                          across restarts.
//   a per-process secret   declared by the process that MADE it, next to the
//                          secret itself (`NODAL_SECRET_SCOPE=process`: Bench
//                          Studio, scripts/lib/bench-studio.mjs). It dies with
//                          the process, and so may its claims.
//
// Any other value of the declaration is refused, loudly: the proxy then
// refuses every link rather than record claims in the wrong place.

import { join } from 'node:path';
import { FileLaunchLedger, MemoryLaunchLedger, type LaunchLedger } from '@nodal-agents/auth';
import { nodalHome } from '@nodal-agents/shared/nodal-home';

/** Declared by the process that made the dashboard's secret. */
export const SECRET_SCOPE_ENV = 'NODAL_SECRET_SCOPE';

/** The folder of the install's home where the claims live. */
export const LAUNCH_CLAIMS_DIR = 'launch-claims';

export function launchLedgerFor(env: Readonly<Record<string, string | undefined>>): LaunchLedger {
  const scope = env[SECRET_SCOPE_ENV];
  if (scope === 'process') return new MemoryLaunchLedger();
  if (scope !== undefined && scope !== 'install') {
    throw new Error(
      `${SECRET_SCOPE_ENV}="${scope}" is not a scope: "install" (the default) or "process".`,
    );
  }
  return new FileLaunchLedger(join(nodalHome(env), LAUNCH_CLAIMS_DIR));
}
