// up-foreground-windows.test.ts — a foreground `up` and its database, on
// Windows, the full stack (#1263).
//
//   · Closing the console of a foreground `up` stops the database: `up`
//     receives SIGHUP (libuv's CTRL_CLOSE_EVENT), stops the runner and the web,
//     then the database within what remains of the console-close bound
//     (`stop-signals.ts`), and says the result in the launcher log.
//   · An `up` that is killed leaves the database running (it is not `up`'s
//     child: pg_ctl started it). The next `up` stops it through the one stop
//     (`stopCluster`) at its orphan step and starts: nothing to do by hand.
//
// It opens console windows: its cases run only under `NODAL_CONSOLE_PROBE=1`
// (the `console-windows` job of `ci-windows.yml`, after the web is built) AND
// in GitHub Actions (`GITHUB_ACTIONS=true`); with the variable alone they are
// skipped, the reason in the title (`console-probe.ts`).

import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { watchProcess } from '@nodal-agents/test-kit';
import { livePostmasterPid, stopCluster } from '../lib/postgres.ts';
import {
  ON_WINDOWS,
  OPENS_WINDOWS_ALLOWED,
  OPENS_WINDOWS_SKIPPED,
  PROBE,
} from './console-probe.ts';
import {
  cliDir,
  closeConsoleOf,
  freshInstall,
  launcherLines,
  sleep,
  upInAConsole,
  within,
  type Install,
} from './foreground-up.ts';

const installs: Install[] = [];

afterAll(async () => {
  for (const install of installs) {
    await execa(process.execPath, ['--import', 'tsx', 'src/index.ts', 'down'], {
      cwd: cliDir,
      env: install.env,
      extendEnv: false,
      reject: false,
      timeout: 120_000,
    });
    if (livePostmasterPid(install.dataDir) !== null) await stopCluster(install.dataDir, 60_000);
  }
}, 300_000);

describe.runIf(PROBE && ON_WINDOWS && !OPENS_WINDOWS_ALLOWED)(
  'console probe declared outside CI',
  () => {
    it.skip(OPENS_WINDOWS_SKIPPED, () => {});
  },
);

describe.runIf(OPENS_WINDOWS_ALLOWED && ON_WINDOWS)(
  'a foreground up and its database on Windows (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    it('closing the console stops the database, and the launcher log says so', async () => {
      const install = freshInstall();
      installs.push(install);
      const fg = await upInAConsole(install);
      const pid = livePostmasterPid(install.dataDir);
      expect(pid).not.toBeNull();
      const postmaster = await watchProcess(pid!);

      await closeConsoleOf(fg.wrapperPid);

      expect(await within(60_000, () => !fg.up.alive())).toBe(true);
      expect(await within(10_000, () => !postmaster.alive())).toBe(true);
      const lines = launcherLines(install);
      expect(
        lines.some((l) => / shutdown cause=SIGHUP$/.test(l)),
        lines.join('\n'),
      ).toBe(true);
      expect(
        lines.some((l) => / shutdown-database state=stopped budgetMs=\d+$/.test(l)),
        lines.join('\n'),
      ).toBe(true);
      expect(livePostmasterPid(install.dataDir)).toBeNull();
      postmaster.release();
      fg.up.release();
    }, 900_000);

    it('an up that is killed leaves the database; the next up stops it and starts', async () => {
      const install = freshInstall();
      installs.push(install);
      const first = await upInAConsole(install);
      const pid = livePostmasterPid(install.dataDir);
      expect(pid).not.toBeNull();
      const postmaster = await watchProcess(pid!);

      expect(first.up.kill('SIGKILL')).toBe(true);
      expect(await within(30_000, () => !first.up.alive())).toBe(true);
      await sleep(2_000);
      expect(postmaster.alive()).toBe(true);
      expect(livePostmasterPid(install.dataDir)).toBe(pid);

      const second = await upInAConsole(install);

      expect(postmaster.alive()).toBe(false);
      const now = livePostmasterPid(install.dataDir);
      expect(now).not.toBeNull();
      expect(now).not.toBe(pid);
      postmaster.release();

      await closeConsoleOf(second.wrapperPid);
      expect(await within(60_000, () => !second.up.alive())).toBe(true);
      second.up.release();
      first.up.release();
    }, 1_500_000);
  },
);
