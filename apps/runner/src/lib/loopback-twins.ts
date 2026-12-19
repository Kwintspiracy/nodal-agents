// lib/loopback-twins.ts — the runner holds the twin of its own port.
//
// The rule and the mechanism live in `@nodal-agents/shared/loopback-twin`: every
// port a browser reaches by `localhost` is held by Nodal on both loopback
// addresses, a twin on the other one relaying to the server. Each server holds
// the twin of ITS OWN port, in its own process, so the two fall together: the
// runner's twin is derived from the port and the bind it listens on, nothing
// else (the dashboard does the same in apps/web/src/instrumentation.ts).
//
// Fail loud (invariant #4), in machine words only (invariant #2: the CLI is what
// speaks to a person): a twin that cannot start ends the boot with an exit code
// the launcher reads, BEFORE the runner listens; a twin lost later ends the
// runner the same way.

import {
  holdOwnLoopbackTwin,
  type HeldLoopbackTwin,
  type OwnLoopbackTwinDeps,
} from '@nodal-agents/shared/loopback-twin';
import type { RunnerEnv } from '../env.ts';

/** Hold the twin of the runner's own port (`PORT`, `BIND`), or end the process. */
export function holdRunnerLoopbackTwin(
  env: Pick<RunnerEnv, 'PORT' | 'BIND'>,
  deps: OwnLoopbackTwinDeps,
): Promise<HeldLoopbackTwin | null> {
  return holdOwnLoopbackTwin({ name: 'runner', port: env.PORT, bind: env.BIND }, deps);
}
