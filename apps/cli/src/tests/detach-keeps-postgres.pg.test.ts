// detach-keeps-postgres.pg.test.ts — the database is not a child of the
// process that starts it, and its one stop reaches it from anywhere (#835,
// #1263).
//
// Since #1263 the cluster is started by `pg_ctl start`, never by the launcher
// itself: it outlives `up --detach`, a foreground `up` stops it through
// `stopCluster`, and a launcher that is killed leaves a cluster the next start
// stops the same way. A cluster started by a version BEFORE #1263 (by the
// embedded-postgres package, as a child of its launcher) is stopped by that
// same stop, and the database starts again afterwards: an update needs nothing.
//
// REAL: a launcher process starts a real cluster and ends the way it is told
// (fixtures/detached-launcher.fixture.ts); this file looks at the cluster from
// the outside — the port, a query, the lockfile — and stops it with the real
// `down` or the real `stopCluster`. A temp NODALAI_HOME (never the owner's
// `~/.nodalai`), a free port well away from the owner's 25444, and whatever is
// left running is stopped in `afterAll` through the watch opened on each
// postmaster while its launcher still lived, never by a pid read from the
// lockfile (#841).

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-detach-pg-'));
  process.env['NODALAI_HOME'] = dir;
  return dir;
});

import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  registerTestCluster,
  unregisterTestCluster,
  watchProcess,
  type ProcessWatch,
  withPostgresClusterStart,
} from '@nodal-agents/test-kit';
import { runDown } from '../commands/down.ts';
import { PG_DATA_DIR } from '../lib/config.ts';
import { findFreePort } from '../lib/ports.ts';
import {
  installSession,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
  stopCluster,
} from '../lib/postgres.ts';
import { processTable } from './process-table-available.ts';
import { STOP_QUESTIONS_BUDGET_MS, downRealCluster, stopRealCluster } from './cluster-probe.ts';

/**
 * Q, the budget of one stop's questions (#1330; 30 s, pinned in
 * cluster-probe.test.ts). Each timeout is what the case had, plus Q per stop it
 * asks, written as a number so that the test keeps its form.
 */
const Q = STOP_QUESTIONS_BUDGET_MS;

// The fixture's own; importing it would run it.
const PASSWORD = 'detached-launcher-password-0123456789';
const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/detached-launcher.fixture.ts', import.meta.url));
const port = await findFreePort('postgres', 25900);
const pgCtl = await resolvePgCtl();

type Mode = 'exits' | 'stops' | 'waits' | 'package';

interface Launched {
  /** The postmaster pid the launcher printed, or null when it never got ready. */
  pid: number | null;
  /** That postmaster, held from the moment its pid was printed. */
  postmaster: ProcessWatch | null;
  /** The launcher, for the modes that wait to be killed. */
  child: ChildProcess;
  /** Its exit, tracked by its own `exit` event, never by probing a pid. */
  exited: Promise<number | null>;
  output: () => string;
}

/** Start the launcher and wait for its READY (or its end). */
async function launch(mode: Mode): Promise<Launched> {
  const entry = registerTestCluster({ dataDir: PG_DATA_DIR, port, pgCtl });
  try {
    return await withPostgresClusterStart(`cli/detach-keeps-postgres:${mode}`, async () => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', fixture, PG_DATA_DIR, String(port), mode, String(Q)],
        { cwd: cliDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      let output = '';
      // A launcher that died before READY has no stdin left to write GO to.
      child.stdin.on('error', () => undefined);
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      const printed = new Promise<number | null>((resolve) => {
        child.stdout.on('data', (b: Buffer) => {
          output += b.toString();
          const ready = /READY pid=(\d+)/.exec(output);
          if (ready) resolve(Number(ready[1]));
        });
        void exited.then(() => resolve(null));
      });
      child.stderr.on('data', (b: Buffer) => (output += b.toString()));
      const pid = await printed;
      const postmaster = pid === null ? null : await watchProcess(pid);
      if (postmaster !== null) held.push(postmaster);
      launchers.push(child);
      const launched = { pid, postmaster, child, exited, output: () => output };
      launchedThisCase.push(launched);
      return launched;
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

/** Say GO and wait for the launcher's end. */
async function goAndWait(launched: Launched): Promise<number | null> {
  launched.child.stdin?.end('GO\n');
  return launched.exited;
}

/** Does something accept a TCP connection on the cluster's port right now? */
function portAnswers(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const done = (answers: boolean): void => {
      socket.destroy();
      resolve(answers);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(2_000, () => done(false));
  });
}

async function waitUntil(check: () => Promise<boolean>, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return check();
}

/** A real query against the cluster, through the CLI's own session, on the served address. */
async function selectTwo(): Promise<number> {
  const client = installSession(port, PASSWORD, 'nodalai');
  await client.connect();
  try {
    const rows = (await client.query('select 1 + 1 as two')) as { two: unknown }[];
    return Number(rows[0]?.two);
  } finally {
    await client.end();
  }
}

/** Every postmaster a launcher of this file started, held since its READY. */
const held: ProcessWatch[] = [];
/** Every launcher of this file, killed in `afterAll` if still there. */
const launchers: ChildProcess[] = [];

/**
 * What a failed case leaves to read (#1297): what each launcher of the case
 * said, and every log under this file's home (the launcher's, the cluster's
 * own). Printed only when the case fails.
 */
const launchedThisCase: Launched[] = [];

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

beforeEach(({ onTestFailed }) => {
  launchedThisCase.length = 0;
  onTestFailed(() => {
    const parts: string[] = ['==== DIAGNOSTIC of the failed case (#1297) ===='];
    for (const l of launchedThisCase)
      parts.push(`---- launcher, postmaster pid ${String(l.pid)} ----`, l.output());
    for (const file of [...filesUnder(join(home, 'logs')), ...filesUnder(`${PG_DATA_DIR}-logs`)]) {
      const text = readFileSync(file, 'utf8').split('\n');
      parts.push(
        `---- ${file} (last ${Math.min(text.length, 300)} lines) ----`,
        text.slice(-300).join('\n'),
      );
    }
    console.error(parts.join('\n'));
  });
});

/**
 * A postmaster a case left running: stopped by the one stop, then, as a last
 * resort, killed through its watch. Never through a pid read from the
 * lockfile: once the cluster is down that number may name anyone, and
 * `stopCluster` signals only a postmaster the process table proves is ours.
 */
async function stopLeftover(postmaster: ProcessWatch | null): Promise<void> {
  if (postmaster === null || !postmaster.alive()) return;
  // Asked again while the system does not answer (#1330); whatever it says,
  // the watch below is the last resort.
  await stopRealCluster('the stop of a leftover postmaster', () =>
    stopCluster(PG_DATA_DIR, 60_000),
  ).catch((err: unknown) =>
    console.warn(`[tests] ${err instanceof Error ? err.message : String(err)}`),
  );
  if (await waitUntil(async () => !postmaster.alive(), 15_000)) return;
  postmaster.kill();
}

async function cleanUpLeftovers(): Promise<void> {
  for (const postmaster of held) await stopLeftover(postmaster);
}

afterAll(async () => {
  for (const child of launchers)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await cleanUpLeftovers();
  for (const postmaster of held.splice(0)) postmaster.release();
  rmSync(home, { recursive: true, force: true });
}, 150_000); // 120 s + 1 stop x Q

// `down` needs a process table on Windows to prove the cluster is ours (see
// process-table-available.ts). Off Windows the single-pid proofs do not.
const canDown = process.platform !== 'win32' || processTable.available;

function skipUnlessStarted(launched: Launched, ctx: { skip: (why: string) => void }): void {
  if (launched.pid === null) {
    console.warn(
      `\n[tests] SKIPPING: this machine will not start a cluster: ${launched.output()}\n`,
    );
    ctx.skip('the cluster did not start here');
  }
}

describe('the database outlives the launcher that started it @cap:installer-et-demarrer/moteur', () => {
  it('up --detach: the cluster answers a query after the launcher has exited', async (ctx) => {
    const launched = await launch('exits');
    skipUnlessStarted(launched, ctx);

    expect(await goAndWait(launched)).toBe(0);
    expect(await portAnswers()).toBe(true);
    expect(await selectTwo()).toBe(2);
    // And it is the very postmaster the launcher started.
    expect(livePostmasterPid(PG_DATA_DIR)).toBe(launched.pid);

    await stopLeftover(launched.postmaster);
  }, 210_000); // 180 s + 1 stop x Q

  it.skipIf(!canDown)(
    '`down` stops it afterwards, and the port is closed',
    async (ctx) => {
      const launched = await launch('exits');
      skipUnlessStarted(launched, ctx);
      expect(await goAndWait(launched)).toBe(0);
      expect(await portAnswers()).toBe(true);

      const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
      let result;
      try {
        result = await downRealCluster('the down under test', () => runDown());
      } finally {
        quiet.mockRestore();
      }

      expect(result.unstopped).toEqual([]);
      expect(await waitUntil(async () => !(await portAnswers()), 20_000)).toBe(true);
      expect(livePostmasterPid(PG_DATA_DIR)).toBeNull();
    },
    270_000, // 240 s + 1 stop x Q
  );

  it.skipIf(!canDown)(
    'a launcher that is killed leaves the cluster running, and the one stop from another process stops it',
    async (ctx) => {
      const launched = await launch('waits');
      skipUnlessStarted(launched, ctx);
      launched.child.kill('SIGKILL');
      await launched.exited;
      expect(await portAnswers()).toBe(true);

      expect(
        await stopRealCluster('the stop from another process', () =>
          stopCluster(PG_DATA_DIR, 60_000),
        ),
      ).toEqual({
        state: 'stopped',
        pid: launched.pid,
      });
      expect(await portAnswers()).toBe(false);
      expect(launched.postmaster!.alive()).toBe(false);
    },
    270_000, // 240 s + 1 stop x Q
  );
});

describe('a foreground up stops the database through the one stop @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!canDown)(
    'the stop says `stopped`, the launcher exits 0, the port is closed',
    async (ctx) => {
      const launched = await launch('stops');
      skipUnlessStarted(launched, ctx);

      expect(await goAndWait(launched)).toBe(0);
      expect(launched.output()).toContain('STOPPED state=stopped');
      expect(await portAnswers()).toBe(false);
      expect(launched.postmaster!.alive()).toBe(false);
    },
    // The launcher's stop asks again within Q (its argv).
    210_000, // 180 s + 1 stop x Q
  );
});

describe('a database started by a version before #1263 @cap:installer-et-demarrer/moteur', () => {
  it.skipIf(!canDown)(
    'the one stop stops it, and the database starts again with this version',
    async (ctx) => {
      rmSync(PG_DATA_DIR, { recursive: true, force: true });
      const launched = await launch('package');
      skipUnlessStarted(launched, ctx);
      // Whatever fails below, this case leaves no cluster to the next one: its
      // launcher is killed and its postmaster stopped through the watch
      // (#1297: a failure here once left both alive, and the next case wrote
      // over the live cluster's lockfile).
      try {
        expect(await selectTwo()).toBe(2);

        // As `up` meets it at its orphan step, or `down` does: from another process.
        expect(
          await stopRealCluster('the stop from another process', () =>
            stopCluster(PG_DATA_DIR, 60_000),
          ),
        ).toEqual({
          state: 'stopped',
          pid: launched.pid,
        });
        expect(await portAnswers()).toBe(false);
      } finally {
        if (launched.child.exitCode === null && launched.child.signalCode === null)
          launched.child.kill('SIGKILL');
        await launched.exited;
        await stopLeftover(launched.postmaster);
      }

      const entry = registerTestCluster({ dataDir: PG_DATA_DIR, port, pgCtl });
      try {
        await withPostgresClusterStart('cli/detach-keeps-postgres:after-package', async () => {
          const handle = await startEmbeddedPostgres(
            PG_DATA_DIR,
            port,
            PASSWORD,
            `${PG_DATA_DIR}-logs`,
          );
          const pid = livePostmasterPid(PG_DATA_DIR);
          if (pid !== null) held.push(await watchProcess(pid));
          try {
            expect(await selectTwo()).toBe(2);
          } finally {
            expect(
              (await stopRealCluster('the stop of the new start', () => handle.stop())).state,
            ).toBe('stopped');
          }
        });
      } finally {
        unregisterTestCluster(entry);
      }
    },
    // Three stops: from another process, the leftover's, the new start's.
    390_000, // 300 s + 3 stops x Q
  );
});

// The handle a start returns stops the cluster THAT start began (#1297). A
// stop that comes late, after another process stopped that cluster and a new
// start put another one in the same folder, must leave the new one alone:
// the handle names its postmaster by pid and start time, not by folder.
describe("a start's handle stops the cluster it began, never the next one of the folder (#1297) @cap:installer-et-demarrer/moteur", () => {
  it.skipIf(!canDown)(
    "C1 stopped from elsewhere, C2 started: the late stop of C1's handle says absent, and C2 runs and answers",
    async () => {
      const entry = registerTestCluster({ dataDir: PG_DATA_DIR, port, pgCtl });
      try {
        await withPostgresClusterStart('cli/detach-keeps-postgres:identity', async () => {
          const h1 = await startEmbeddedPostgres(
            PG_DATA_DIR,
            port,
            PASSWORD,
            `${PG_DATA_DIR}-logs`,
          );
          const c1 = livePostmasterPid(PG_DATA_DIR);
          if (c1 !== null) held.push(await watchProcess(c1));
          // `down`, or the orphan step of another `up`: whatever runs in the folder.
          expect(
            await stopRealCluster('the stop of C1 from elsewhere', () =>
              stopCluster(PG_DATA_DIR, 60_000),
            ),
          ).toEqual({ state: 'stopped', pid: c1 });

          const h2 = await startEmbeddedPostgres(
            PG_DATA_DIR,
            port,
            PASSWORD,
            `${PG_DATA_DIR}-logs`,
          );
          const c2 = livePostmasterPid(PG_DATA_DIR);
          if (c2 !== null) held.push(await watchProcess(c2));
          try {
            const late = await stopRealCluster('the late stop of C1', () => h1.stop());
            expect({
              late: late.state,
              running: livePostmasterPid(PG_DATA_DIR),
              answers: await selectTwo(),
            }).toEqual({ late: 'absent', running: c2, answers: 2 });
          } finally {
            expect((await stopRealCluster('the stop of C2', () => h2.stop())).state).toBe(
              'stopped',
            );
          }
        });
      } finally {
        unregisterTestCluster(entry);
      }
    },
    // Three stops: C1 from elsewhere, C1's late one, C2's.
    390_000, // 300 s + 3 stops x Q
  );
});

// The cleanup of this file must reach only the postmasters it started (review
// pass 2 of #857). A pid read from the lockfile is a number: the lockfile can
// outlive its cluster, and Windows hands the pid to the next process that
// asks, on CI another package's vitest worker.
describe('the cleanup of this file reaches only the postmasters it started (#841)', () => {
  it('a live stranger named by the lockfile survives the cleanup', async () => {
    // This case writes a lockfile into the folder: a postmaster still running
    // there (a case before it that failed) is said, never written over.
    expect(
      livePostmasterPid(PG_DATA_DIR),
      `a postmaster still runs in ${PG_DATA_DIR}: this case would write over its lockfile`,
    ).toBeNull();
    const stranger = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise<void>((resolve) => stranger.once('spawn', () => resolve()));
    mkdirSync(PG_DATA_DIR, { recursive: true });
    const lockfile = join(PG_DATA_DIR, 'postmaster.pid');
    const seconds = Math.floor(Date.now() / 1000);
    writeFileSync(lockfile, `${String(stranger.pid)}\n${PG_DATA_DIR}\n${String(seconds)}\n`);
    try {
      await cleanUpLeftovers();
      // Not through stopRealCluster: the promise here is that the stranger is
      // not signalled, and every refusal keeps it, UNCONFIRMED included (#1330).
      expect(await stopCluster(PG_DATA_DIR, 60_000)).toMatchObject({ state: 'refused' });
      await new Promise((r) => setTimeout(r, 500));
      expect([stranger.exitCode, stranger.signalCode]).toEqual([null, null]);
    } finally {
      stranger.kill('SIGKILL');
      rmSync(lockfile, { force: true });
    }
  }, 150_000); // 120 s + 1 stop x Q (cleanUpLeftovers: one leftover at most)
});
