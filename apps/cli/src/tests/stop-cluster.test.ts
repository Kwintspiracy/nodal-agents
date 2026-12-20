// stop-cluster.test.ts — THE stop of the cluster (#1263, #1281): it reads the
// state, acts only on a postmaster proven to be this install's, reads the
// state again, and says what it found. Five results, each from a real
// lockfile in a temp data directory; the process table, root and `pg_ctl stop`
// are injected, so nothing is launched and every case runs on every system.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  databaseStateOf,
  describeStopResult,
  startedIdentity,
  startFailureHint,
  stopCluster,
  withDatabaseState,
  type StopDeps,
  type StopResult,
} from '../lib/postgres.ts';
import type { LaunchOutcome } from '../lib/postgres-launch.ts';
import type { ClaimVerdict } from '../lib/orphans.ts';

const OURS: ClaimVerdict = { verdict: 'ours', reason: 'matches the lockfile' };
const NOT_OURS: ClaimVerdict = { verdict: 'not-ours', reason: 'started after the lockfile' };
const UNKNOWN: ClaimVerdict = { verdict: 'unknown', reason: 'a date is missing' };
const PID = 777_001;

let dataDir: string;
beforeEach(() => {
  dataDir = join(mkdtempSync(join(tmpdir(), 'nodal-stop-cluster-')), 'pg-data');
  mkdirSync(dataDir);
});
afterEach(() => {
  rmSync(join(dataDir, '..'), { recursive: true, force: true });
});

const writeLockfile = (pid: number, dir = dataDir): void =>
  writeFileSync(join(dataDir, 'postmaster.pid'), `${pid}\n${dir}\n1734567890\n25432\n`);

const outcome = (o: Partial<LaunchOutcome>): LaunchOutcome => ({
  exitCode: 0,
  text: '',
  stdout: '',
  boundReached: false,
  startError: null,
  ms: 0,
  ...o,
});

/**
 * A world with one postmaster, PID, alive until `pg_ctl stop` ends it (or
 * not). Each `pg_ctl stop` asked is recorded with its data directory.
 */
function world(opts: {
  claim?: ClaimVerdict;
  owned?: number[];
  root?: boolean;
  stop?: () => Promise<LaunchOutcome>;
  /** Whether pg_ctl's run ends the postmaster. */
  stopEnds?: boolean;
}): { deps: StopDeps; asked: string[]; alive: Set<number> } {
  const alive = new Set([PID]);
  const asked: string[] = [];
  return {
    alive,
    asked,
    deps: {
      ownership: async () => ({ owned: new Set(opts.owned ?? [PID]), claim: opts.claim ?? OURS }),
      isRunning: (pid) => alive.has(pid),
      isRoot: () => opts.root ?? false,
      runStop: async (dir) => {
        asked.push(dir);
        const r = opts.stop ? await opts.stop() : outcome({});
        if (opts.stopEnds ?? true) alive.delete(PID);
        return r;
      },
    },
  };
}

describe('stopCluster @cap:installer-et-demarrer/moteur', () => {
  it('absent: no lockfile; nothing is asked of pg_ctl', async () => {
    const w = world({});
    expect(await stopCluster(dataDir, 60_000, w.deps)).toEqual({
      state: 'absent',
      detail: `no postmaster claims ${dataDir}`,
    });
    expect(w.asked).toEqual([]);
  });

  it('absent: a lockfile whose pid has exited, said as that and not as a stop', async () => {
    writeLockfile(PID);
    const w = world({});
    w.alive.clear();
    const r = await stopCluster(dataDir, 60_000, w.deps);
    expect(r).toEqual({
      state: 'absent',
      detail: `postmaster.pid in ${dataDir} names pid ${PID}, which has exited`,
    });
    expect(describeStopResult(r)).not.toMatch(/stopped/);
    expect(w.asked).toEqual([]);
  });

  it('stopped: ours, pg_ctl stop asked once, the pid read gone afterwards', async () => {
    writeLockfile(PID);
    const w = world({});
    expect(await stopCluster(dataDir, 60_000, w.deps)).toEqual({ state: 'stopped', pid: PID });
    expect(w.asked).toHaveLength(1);
  });

  it('the request goes out whatever the budget, zero included; the budget bounds only the wait', async () => {
    writeLockfile(PID);
    for (const budget of [300, 0]) {
      const w = world({ stopEnds: false });
      const began = Date.now();
      const r = await stopCluster(dataDir, budget, w.deps);
      expect({ asked: w.asked, r }).toEqual({
        asked: [dataDir],
        r: { state: 'still-running', pid: PID, budgetMs: budget },
      });
      expect(Date.now() - began).toBeLessThan(budget + 2_000);
    }
  });

  it('still-running: ours, asked, still there when the budget runs out', async () => {
    writeLockfile(PID);
    const w = world({ stopEnds: false });
    expect(await stopCluster(dataDir, 300, w.deps)).toEqual({
      state: 'still-running',
      pid: PID,
      budgetMs: 300,
    });
  });

  it("Nodal's bound first: the state is read again, stopped or still running, never pg_ctl's words", async () => {
    writeLockfile(PID);
    const ended = world({
      stop: async () =>
        outcome({ boundReached: true, exitCode: null, text: 'server does not shut down' }),
    });
    expect(await stopCluster(dataDir, 300, ended.deps)).toEqual({ state: 'stopped', pid: PID });
    const kept = world({
      stopEnds: false,
      stop: async () => outcome({ boundReached: true, exitCode: null }),
    });
    expect((await stopCluster(dataDir, 300, kept.deps)).state).toBe('still-running');
  });

  it('refused: pg_ctl answers non-zero before the bound, with its code and its words', async () => {
    writeLockfile(PID);
    const w = world({
      stopEnds: false,
      stop: async () =>
        outcome({
          exitCode: 1,
          text: 'pg_ctl: could not send stop signal (PID: 777001): Operation not permitted\n',
        }),
    });
    expect(await stopCluster(dataDir, 60_000, w.deps)).toEqual({
      state: 'refused',
      pid: PID,
      code: 'PG_CTL_REFUSED',
      detail:
        'pg_ctl stop exited 1: pg_ctl: could not send stop signal (PID: 777001): Operation not permitted',
    });
  });

  // After every return of pg_ctl, the state read again gives the result:
  // pg_ctl's code alone never does. One row per case.
  const afterPgCtl: Array<{
    case: string;
    pgCtl: Partial<LaunchOutcome>;
    gone: boolean;
    expected: StopResult['state'];
    code?: string;
  }> = [
    { case: 'exit 0, read gone', pgCtl: { exitCode: 0 }, gone: true, expected: 'stopped' },
    {
      case: 'exit 0, read still there until the budget runs out',
      pgCtl: { exitCode: 0 },
      gone: false,
      expected: 'still-running',
    },
    {
      case: "Nodal's bound, read gone",
      pgCtl: { exitCode: null, boundReached: true },
      gone: true,
      expected: 'stopped',
    },
    {
      case: "Nodal's bound, read still there",
      pgCtl: { exitCode: null, boundReached: true },
      gone: false,
      expected: 'still-running',
    },
    {
      case: 'non-zero before the bound, read gone (stopped by something else, #1281)',
      pgCtl: { exitCode: 1, text: 'pg_ctl: PID file "x/postmaster.pid" does not exist\n' },
      gone: true,
      expected: 'absent',
    },
    {
      case: 'non-zero before the bound, read still there',
      pgCtl: { exitCode: 1, text: 'pg_ctl: could not send stop signal\n' },
      gone: false,
      expected: 'refused',
      code: 'PG_CTL_REFUSED',
    },
  ];
  for (const row of afterPgCtl) {
    it(`after pg_ctl: ${row.case} → ${row.expected}${row.code ? ` ${row.code}` : ''}`, async () => {
      writeLockfile(PID);
      const w = world({ stopEnds: row.gone, stop: async () => outcome(row.pgCtl) });
      const r = await stopCluster(dataDir, 300, w.deps);
      expect(r.state).toBe(row.expected);
      if (row.code !== undefined) expect(r).toMatchObject({ code: row.code });
      expect(w.asked).toHaveLength(1);
    });
  }

  it('after pg_ctl, non-zero and gone: absent, with what pg_ctl said, and never "stopped"', async () => {
    writeLockfile(PID);
    const w = world({
      stop: async () =>
        outcome({ exitCode: 1, text: 'pg_ctl: PID file "x/postmaster.pid" does not exist\n' }),
    });
    const r = await stopCluster(dataDir, 60_000, w.deps);
    expect(r).toEqual({
      state: 'absent',
      detail:
        `pid ${PID} had exited by the time pg_ctl ran, stopped by something else ` +
        '(pg_ctl stop exited 1: pg_ctl: PID file "x/postmaster.pid" does not exist)',
    });
    expect(describeStopResult(r)).not.toMatch(/was stopped/);
  });

  it('after pg_ctl, the reading fails: unknown, the stop said as requested', async () => {
    writeLockfile(PID);
    for (const pgCtl of [
      { exitCode: 0 },
      { exitCode: 1 },
      { exitCode: null, boundReached: true },
    ]) {
      const w = world({ stop: async () => outcome(pgCtl) });
      let calls = 0;
      w.deps.isRunning = () => {
        calls++;
        if (calls > 1) throw Object.assign(new Error('table unreadable'), { code: 'EPERM' });
        return true;
      };
      expect(await stopCluster(dataDir, 300, w.deps)).toEqual({
        state: 'unknown',
        pid: PID,
        reason: 'table unreadable (EPERM)',
        stopRequested: true,
      });
    }
  });

  it('refused: pg_ctl cannot be found or started', async () => {
    writeLockfile(PID);
    const missing = world({
      stopEnds: false,
      stop: async () => {
        throw new Error('EMBEDDED_POSTGRES_BINARY_UNKNOWN: no path for pg_ctl');
      },
    });
    expect(await stopCluster(dataDir, 60_000, missing.deps)).toMatchObject({
      state: 'refused',
      code: 'PG_CTL_NOT_FOUND',
    });
    const unstartable = world({
      stopEnds: false,
      stop: async () => outcome({ exitCode: null, startError: new Error('spawn EACCES') }),
    });
    expect(await stopCluster(dataDir, 60_000, unstartable.deps)).toMatchObject({
      state: 'refused',
      code: 'PG_CTL_NOT_FOUND',
      detail: 'pg_ctl could not be started (spawn EACCES)',
    });
  });

  it('refused, nothing asked of pg_ctl: not ours, unconfirmed, no pid, another data dir, root', async () => {
    const cases: { name: string; setup: () => void; w: ReturnType<typeof world>; code: string }[] =
      [
        {
          name: 'not ours',
          setup: () => writeLockfile(PID),
          w: world({ claim: NOT_OURS, owned: [] }),
          code: 'FOREIGN',
        },
        {
          name: 'unconfirmed',
          setup: () => writeLockfile(PID),
          w: world({ claim: UNKNOWN, owned: [] }),
          code: 'UNCONFIRMED',
        },
        {
          name: 'owned under another number',
          setup: () => writeLockfile(PID),
          w: world({ claim: UNKNOWN, owned: [PID + 1] }),
          code: 'UNCONFIRMED',
        },
        {
          name: 'no pid',
          setup: () => writeFileSync(join(dataDir, 'postmaster.pid'), 'garbage\n'),
          w: world({}),
          code: 'NO_PID',
        },
        {
          name: 'another data dir',
          setup: () => writeLockfile(PID, join(dataDir, '..', 'other')),
          w: world({}),
          code: 'NO_PID',
        },
        { name: 'root', setup: () => writeLockfile(PID), w: world({ root: true }), code: 'ROOT' },
      ];
    for (const c of cases) {
      c.setup();
      const r = await stopCluster(dataDir, 60_000, c.w.deps);
      expect({ name: c.name, state: r.state, code: r.state === 'refused' ? r.code : null }).toEqual(
        {
          name: c.name,
          state: 'refused',
          code: c.code,
        },
      );
      expect(c.w.asked).toEqual([]);
      expect(c.w.alive.has(PID)).toBe(true);
    }
  });

  it('root: refused as ROOT whatever the ownership reading would say, and that reading is not made', async () => {
    // Root can stop no postmaster: the reason is root, before whose it is.
    // Root often cannot read another account's process at all (a container
    // without CAP_SYS_PTRACE), which used to come out as UNCONFIRMED.
    const readings: Array<{ name: string; ownership: StopDeps['ownership'] }> = [
      { name: 'ours', ownership: async () => ({ owned: new Set([PID]), claim: OURS }) },
      { name: 'not ours', ownership: async () => ({ owned: new Set<number>(), claim: NOT_OURS }) },
      {
        name: 'unconfirmed',
        ownership: async () => ({ owned: new Set<number>(), claim: UNKNOWN }),
      },
      {
        name: 'unreadable',
        ownership: async () => {
          throw Object.assign(new Error('EACCES reading /proc'), { code: 'EACCES' });
        },
      },
    ];
    for (const reading of readings) {
      writeLockfile(PID);
      const w = world({ root: true });
      let asked = 0;
      const ownership: StopDeps['ownership'] = async (dir) => {
        asked++;
        return reading.ownership!(dir);
      };
      const r = await stopCluster(dataDir, 60_000, { ...w.deps, ownership });
      expect({ name: reading.name, r, ownershipAsked: asked }).toEqual({
        name: reading.name,
        r: {
          state: 'refused',
          pid: PID,
          code: 'ROOT',
          detail:
            'pg_ctl refuses to run as root; run `nodal-agents down` from the account that started it',
        },
        ownershipAsked: 0,
      });
      expect(w.asked).toEqual([]);
      expect(w.alive.has(PID)).toBe(true);
    }
  });

  it('refused: the lockfile names another pid by the time pg_ctl would run', async () => {
    writeLockfile(PID);
    const w = world({});
    const deps: StopDeps = {
      ...w.deps,
      ownership: async () => {
        writeLockfile(PID + 5);
        return { owned: new Set([PID]), claim: OURS };
      },
    };
    expect(await stopCluster(dataDir, 60_000, deps)).toMatchObject({
      state: 'refused',
      code: 'LOCKFILE_CHANGED',
    });
    expect(w.asked).toEqual([]);
  });

  it('unknown: the lockfile cannot be read; its reason, and no stop requested', async () => {
    mkdirSync(join(dataDir, 'postmaster.pid'));
    const w = world({});
    const r = await stopCluster(dataDir, 60_000, w.deps);
    expect(r).toMatchObject({ state: 'unknown', pid: null, stopRequested: false });
    expect((r as Extract<StopResult, { state: 'unknown' }>).reason).toMatch(/\(EISDIR\)$/);
    expect(w.asked).toEqual([]);
  });

  it('unknown: the ownership cannot be read', async () => {
    writeLockfile(PID);
    const w = world({});
    const r = await stopCluster(dataDir, 60_000, {
      ...w.deps,
      ownership: async () => {
        throw Object.assign(new Error('the process table did not answer'), { code: 'ETIMEDOUT' });
      },
    });
    expect(r).toEqual({
      state: 'unknown',
      pid: PID,
      reason: 'the process table did not answer (ETIMEDOUT)',
      stopRequested: false,
    });
  });

  it('unknown: the state cannot be read AFTER the stop; the stop is said as requested', async () => {
    writeLockfile(PID);
    const w = world({ stopEnds: false });
    let asks = 0;
    const r = await stopCluster(dataDir, 60_000, {
      ...w.deps,
      isRunning: () => {
        asks += 1;
        if (asks > 1) throw new Error('EPERM reading the process');
        return true;
      },
    });
    expect(r).toMatchObject({ state: 'unknown', pid: PID, stopRequested: true });
  });
});

describe('the state, added to the error that stopped a start @cap:installer-et-demarrer/moteur', () => {
  it('the same error object, its text word for word, then one line of state', () => {
    class MigrationError extends Error {
      code = 'MIGRATION_FAILED';
    }
    const original = new MigrationError('relation "x" does not exist');
    const results: StopResult[] = [
      { state: 'stopped', pid: 1 },
      { state: 'absent', detail: 'no postmaster claims /d' },
      { state: 'still-running', pid: 1, budgetMs: 60_000 },
      { state: 'refused', pid: 1, code: 'ROOT', detail: 'pg_ctl refuses to run as root' },
      { state: 'unknown', pid: null, reason: 'EISDIR', stopRequested: false },
    ];
    for (const r of results) {
      const e = new MigrationError(original.message);
      const out = withDatabaseState(e, r);
      expect(out).toBe(e);
      expect(out).toBeInstanceOf(MigrationError);
      expect((out as MigrationError).code).toBe('MIGRATION_FAILED');
      expect(out.message).toBe(`relation "x" does not exist\n  ${describeStopResult(r)}`);
      // The state travels with the error, for a caller that has to act on it.
      expect(databaseStateOf(out)).toEqual(r);
    }
    expect(databaseStateOf(new Error('before any launch'))).toBeNull();
    expect(databaseStateOf('not an error')).toBeNull();
  });

  it('each result is said for what it is', () => {
    expect(describeStopResult({ state: 'stopped', pid: 12 })).toBe(
      'The database (pid 12) was stopped.',
    );
    expect(describeStopResult({ state: 'still-running', pid: 12, budgetMs: 60_000 })).toBe(
      'The database (pid 12) is still running 60 s after it was asked to stop; `nodal-agents down` stops it.',
    );
    expect(
      describeStopResult({ state: 'unknown', pid: 12, reason: 'EPERM', stopRequested: true }),
    ).toBe('The state of the database could not be read: EPERM. A stop had been requested.');
    expect(
      describeStopResult({
        state: 'refused',
        pid: 12,
        code: 'FOREIGN',
        detail: 'not this install’s',
      }),
    ).toBe('The database (pid 12) was not stopped: not this install’s. Nothing was signalled.');
  });
});

// The two intentions of a stop (#1297). The handle a start returns stops the
// cluster THAT start began, named by pid AND start time (postmaster.pid, line
// 3); `down` and the orphan step stop whatever runs in the folder.
describe('stopCluster given the identity of the cluster a start began (#1297) @cap:installer-et-demarrer/moteur', () => {
  const STARTED = 1_734_567_890;
  const writeIdentity = (pid: number, seconds: number): void =>
    writeFileSync(join(dataDir, 'postmaster.pid'), `${pid}\n${dataDir}\n${seconds}\n25432\n`);

  it('another postmaster claims the folder: absent, both named, nothing asked of pg_ctl, and it runs on', async () => {
    writeIdentity(PID, STARTED);
    const w = world({});
    const mine = { pid: 777_002, startedAtSeconds: STARTED - 120 };
    expect(await stopCluster(dataDir, 60_000, w.deps, mine)).toEqual({
      state: 'absent',
      detail:
        `the postmaster this start began (pid 777002, started at ${STARTED - 120}) no longer claims ${dataDir}; ` +
        `pid ${PID}, started at ${STARTED} does, started by another start, and was left running`,
    });
    expect({ asked: w.asked, running: w.alive.has(PID) }).toEqual({ asked: [], running: true });
  });

  it('the same pid with another start time is another postmaster: absent, nothing asked', async () => {
    writeIdentity(PID, STARTED);
    const w = world({});
    const r = await stopCluster(dataDir, 60_000, w.deps, {
      pid: PID,
      startedAtSeconds: STARTED - 60,
    });
    expect(r.state).toBe('absent');
    expect({ asked: w.asked, running: w.alive.has(PID) }).toEqual({ asked: [], running: true });
  });

  it('its own postmaster: stopped, as without an identity', async () => {
    writeIdentity(PID, STARTED);
    const w = world({});
    expect(
      await stopCluster(dataDir, 60_000, w.deps, { pid: PID, startedAtSeconds: STARTED }),
    ).toEqual({ state: 'stopped', pid: PID });
    expect(w.asked).toHaveLength(1);
  });

  it('without an identity (down, the orphan step), whatever runs in the folder is stopped', async () => {
    writeIdentity(PID, STARTED);
    const w = world({});
    expect(await stopCluster(dataDir, 60_000, w.deps)).toEqual({ state: 'stopped', pid: PID });
  });

  it('the reading before pg_ctl compares the identity: the same pid restarted in between is not obeyed', async () => {
    writeIdentity(PID, STARTED);
    const w = world({});
    const deps: StopDeps = {
      ...w.deps,
      // Between the first reading and the one before pg_ctl, the folder's
      // postmaster is replaced by one the OS gave the same pid.
      ownership: async () => {
        writeIdentity(PID, STARTED + 30);
        return { owned: new Set([PID]), claim: OURS };
      },
    };
    expect(await stopCluster(dataDir, 60_000, deps)).toEqual({
      state: 'refused',
      pid: PID,
      code: 'LOCKFILE_CHANGED',
      detail: `postmaster.pid no longer names the postmaster decided on (pid ${PID}, started at ${STARTED})`,
    });
    expect(w.asked).toEqual([]);
  });
});

// What the start reads right after `pg_ctl start -w`: the identity its handle
// stops. A lockfile that does not give it whole is an error, never a stop by
// pid alone (#1297). Its catch then stops whatever runs in the folder, under
// the start lock (startEmbeddedPostgres).
describe('startedIdentity: the postmaster a start has just begun (#1297) @cap:installer-et-demarrer/moteur', () => {
  it('pid and start time: the identity', () => {
    writeFileSync(join(dataDir, 'postmaster.pid'), `${PID}\n${dataDir}\n1734567890\n25432\n`);
    expect(startedIdentity(dataDir)).toEqual({ pid: PID, startedAtSeconds: 1734567890 });
  });

  it('no start time, no pid, another folder, no file: EMBEDDED_POSTGRES_UNIDENTIFIED, with what the lockfile is', () => {
    const file = join(dataDir, 'postmaster.pid');
    const said: string[] = [];
    for (const content of [
      `${PID}\n${dataDir}\n\n25432\n`,
      `\n${dataDir}\n1734567890\n25432\n`,
      `${PID}\n${join(dataDir, '..', 'elsewhere')}\n1734567890\n25432\n`,
      null,
    ]) {
      if (content === null) rmSync(file, { force: true });
      else writeFileSync(file, content);
      try {
        startedIdentity(dataDir);
        said.push('no error');
      } catch (err) {
        said.push((err as Error).message);
      }
    }
    const lead = `EMBEDDED_POSTGRES_UNIDENTIFIED: pg_ctl started the database, but ${file} does not name its postmaster with a pid and a start time`;
    expect(said).toEqual([
      `${lead}: it names pid ${PID} and no start time`,
      `${lead}: it names no pid`,
      `${lead}: it names another folder, ${join(dataDir, '..', 'elsewhere')}`,
      `${lead}: there is no such file`,
    ]);
  });
});

// The one line a failed start adds to Postgres's own words. No test held it
// since it came in (4d79106dd): proven here on the texts a start gives.
describe('startFailureHint: what a failed start adds to its text @cap:installer-et-demarrer/moteur', () => {
  it('the shared-memory FATAL gets the line saying what to do; any other text gets nothing', () => {
    const fatal =
      'pg_ctl could not start the database (exit 1):\n' +
      '2026-09-18 17:56:31.551 +08 [58844] FATAL:  pre-existing shared memory block is still in use';
    expect(startFailureHint(fatal)).toBe(
      '\n  → A previous Postgres crashed without releasing its Windows shared-memory ' +
        'block. Reboot the machine to clear the orphan kernel object, then retry. ' +
        'No data is lost; pg-data is preserved.',
    );
    for (const other of [
      'pg_ctl could not start the database (exit 1):\n[4242] FATAL:  could not create any TCP/IP sockets',
      'pg_ctl did not return within 210 s',
      '',
    ]) {
      expect(startFailureHint(other)).toBe('');
    }
  });
});
