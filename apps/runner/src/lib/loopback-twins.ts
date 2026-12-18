// lib/loopback-twins.ts — the runner holds the loopback twins its launcher hands it.
//
// The rule and the mechanism live in `@nodal-agents/shared/loopback-twin`: every
// port a browser reaches by `localhost` is held by Nodal on both loopback
// addresses, a twin on the other one relaying to the server. The launcher (the
// CLI's `up`) decides WHICH ports, for the dashboard and for this runner, and
// passes them as LOOPBACK_TWINS. The runner hosts them because its process is
// the one every start mode keeps alive, records and stops (foreground, detached,
// `down`, the next start's sweep): a twin that lives in it can neither outlive
// it as an orphan nor die without it.
//
// Fail loud (invariant #4), in machine words only (invariant #2: the CLI is what
// speaks to a person):
//   - a twin that cannot start ends the boot, BEFORE the runner listens, so a
//     start is never declared healthy with one address left to another program;
//   - a twin that stops listening later ends the runner: what relied on it is
//     gone, and the launcher sees the runner exit.

import {
  formatLoopbackAddress,
  holdLoopbackTwins,
  LoopbackTwinError,
  type LoopbackTwins,
  type LoopbackTwinSpec,
} from '@nodal-agents/shared/loopback-twin';

export interface LoopbackTwinsDeps {
  /** Ends the process. Injected so a test can watch it instead of dying. */
  exit: (code: number) => void;
  log: Pick<Console, 'warn' | 'error'>;
}

const where = (s: LoopbackTwinSpec): string => formatLoopbackAddress(s.listen, s.port);
const target = (s: LoopbackTwinSpec): string => formatLoopbackAddress(s.target, s.port);

/**
 * Hold the twins, or end the process. Resolves to the held twins (null when it
 * had to exit), each state written to the log.
 */
export async function startLoopbackTwins(
  specs: readonly LoopbackTwinSpec[],
  deps: LoopbackTwinsDeps,
): Promise<LoopbackTwins | null> {
  let twins: LoopbackTwins;
  try {
    twins = await holdLoopbackTwins(specs, {
      onLost: (spec, cause) => {
        const code = (cause as NodeJS.ErrnoException).code ?? 'closed';
        deps.log.error(`[loopback-twin] lost ${where(spec)} (${code}); the runner stops`);
        deps.exit(1);
      },
    });
  } catch (err) {
    if (err instanceof LoopbackTwinError) {
      deps.log.error(`[loopback-twin] ${err.code} ${where(err.spec)}; the runner does not start`);
    } else {
      deps.log.error('[loopback-twin] could not start:', err);
    }
    deps.exit(1);
    return null;
  }
  for (const twin of twins.twins) {
    deps.log.warn(
      twin.state === 'held'
        ? `[loopback-twin] held ${where(twin.spec)} -> ${target(twin.spec)}`
        : `[loopback-twin] absent ${where(twin.spec)}: this machine has no such address`,
    );
  }
  return twins;
}
