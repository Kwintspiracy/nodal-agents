// launcher-race-cut.ts — when a test that runs `nodal-agents up` may stop the
// cluster under its launchers (`runUpsOnce` in postgres-password.pg.test.ts).
//
// The cut stops the cluster so that a launcher fails at its next database step
// and never reaches the runner or the web. It must not come while the race
// between launchers is still open: a launcher that fails on the cut releases
// the start lock, and one that had not reached the lock yet then takes it
// freely and starts the database again, which proves nothing about the lock.
// So the race is decided first:
// every launcher has said its database is ready, or has ended.

/** How long after a launcher's ready line the cut comes when the case's own condition never holds. */
export const CUT_AFTER_READY_MS = 2_000;

export interface LauncherSeen {
  /** It said `Postgres ready on port`. */
  ready: boolean;
  /** It has exited. */
  ended: boolean;
}

export function cutDue(state: {
  /** The case's own condition held. */
  reached: boolean;
  /** When a launcher first said it was ready, or null. */
  readySince: number | null;
  now: number;
  launchers: readonly LauncherSeen[];
}): boolean {
  const decided = state.launchers.every((l) => l.ready || l.ended);
  if (!decided) return false;
  if (state.reached && state.launchers.some((l) => l.ready)) return true;
  return state.readySince !== null && state.now - state.readySince > CUT_AFTER_READY_MS;
}
