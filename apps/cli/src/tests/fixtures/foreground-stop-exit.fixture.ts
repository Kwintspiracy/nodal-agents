// foreground-stop-exit.fixture.ts — the last line of `up`'s foreground stop,
// as up.ts writes it (`process.exit(await stopForeground(…))`), in a process
// of its own, so the test reads the exit code the process really ends with.
// The steps are stand-ins except the launcher's log, which is the real one
// (under NODALAI_HOME, set by the test). The record's clearing throws when
// argv[2] is `unclearable`.

import { stopForeground } from '../../lib/foreground-stop.ts';
import { logLauncherEvent } from '../../lib/launcher-log.ts';

const unclearable = process.argv[2] === 'unclearable';

process.exit(
  await stopForeground({
    readRecorded: () => [],
    stopHeld: async () => {},
    sweep: async () => [],
    stopDatabase: async () => {},
    clearRecord: () => {
      if (unclearable) {
        throw new Error('The record of the processes at X could not be written: EACCES');
      }
    },
    logEvent: (detail) => logLauncherEvent('record-not-cleared', detail),
    recordPath: 'X',
  }),
);
