// start-lock.test.ts — one start at a time, per Nodal folder.
//
// The lock file is real (a temporary folder); the two OS questions about a
// holder (is the pid running, when did it start) are given by the test, so
// every verdict is reached on every platform. The last block takes the lock in
// real child processes with the real OS probes: kept alive, ended through
// process.exit, and killed outright.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  START_LOCK_FILE,
  StartLockError,
  acquireStartLock,
  judgeHolder,
  readHolder,
  type HolderProbes,
  type StartLockHolder,
} from '../lib/start-lock.ts';

const root = mkdtempSync(join(tmpdir(), 'nodal-start-lock-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function newDir(): string {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  return dir;
}

const ME_STARTED = 1_700_000_000_000;
/** This process runs and started at ME_STARTED; `others` say what other pids are. */
function probes(others: Record<number, { running: boolean; startedAt: number | null }> = {}) {
  return {
    isRunning: (pid: number) => (pid === process.pid ? true : (others[pid]?.running ?? false)),
    startedAtMs: async (pid: number) =>
      pid === process.pid ? ME_STARTED : (others[pid]?.startedAt ?? null),
  } satisfies HolderProbes;
}

function holder(over: Partial<StartLockHolder> = {}): StartLockHolder {
  return {
    pid: 424242,
    startedAt: 1_600_000_000_000,
    nonce: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    command: 'up',
    since: '2026-12-18T08:00:00.000Z',
    ...over,
  };
}

function plant(dir: string, h: StartLockHolder, name = START_LOCK_FILE): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(h));
  return path;
}

async function refusal(p: Promise<unknown>): Promise<StartLockError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof StartLockError) return err;
    throw err;
  }
  throw new Error('the lock was taken');
}

describe('judgeHolder: a holder is gone only on a proof @cap:installer-et-demarrer/moteur', () => {
  it('a pid that no longer runs is gone', () => {
    expect(judgeHolder(holder(), { running: false, startedAt: null }).state).toBe('gone');
  });
  it('a running pid born at another time is gone (a recycled pid)', () => {
    const h = holder();
    expect(judgeHolder(h, { running: true, startedAt: h.startedAt! + 60_000 }).state).toBe('gone');
  });
  it('a running pid born at the recorded time is alive', () => {
    const h = holder();
    expect(judgeHolder(h, { running: true, startedAt: h.startedAt! + 40 }).state).toBe('alive');
  });
  it('a running pid with no recorded start time, or none readable, is unknown, never gone', () => {
    expect(judgeHolder(holder({ startedAt: null }), { running: true, startedAt: 5 }).state).toBe(
      'unknown',
    );
    expect(judgeHolder(holder(), { running: true, startedAt: null }).state).toBe('unknown');
  });
});

describe('acquireStartLock @cap:installer-et-demarrer/moteur', () => {
  it('writes who holds it, and release removes it', async () => {
    const dir = newDir();
    const lock = await acquireStartLock('up', { dir, probes: probes() });
    const written = readHolder(lock.path);
    expect(written).toMatchObject({ pid: process.pid, startedAt: ME_STARTED, command: 'up' });
    expect(lock.tookOver).toBeNull();
    lock.release();
    expect(existsSync(lock.path)).toBe(false);
    lock.release(); // idempotent
  });

  it('a live holder: START_LOCK_HELD naming it, and its file untouched', async () => {
    const dir = newDir();
    const h = holder();
    const path = plant(dir, h);
    const before = readFileSync(path, 'utf-8');
    const err = await refusal(
      acquireStartLock('up', {
        dir,
        probes: probes({ [h.pid]: { running: true, startedAt: h.startedAt } }),
      }),
    );
    expect(err.code).toBe('START_LOCK_HELD');
    expect(err.message).toContain(`pid ${h.pid}`);
    expect(err.message).toContain('Nothing was written');
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('a holder whose pid no longer runs is taken over, and said', async () => {
    const dir = newDir();
    const h = holder();
    const path = plant(dir, h);
    const lock = await acquireStartLock('up', { dir, probes: probes() });
    expect(lock.tookOver).toEqual(h);
    expect(readHolder(path)?.pid).toBe(process.pid);
    // The takeover's own lock is gone too.
    expect(existsSync(`${path}.takeover-${h.nonce}`)).toBe(false);
    lock.release();
  });

  it('a holder whose pid now runs another process (other start time) is taken over', async () => {
    const dir = newDir();
    const h = holder();
    plant(dir, h);
    const lock = await acquireStartLock('up', {
      dir,
      probes: probes({ [h.pid]: { running: true, startedAt: h.startedAt! + 3_600_000 } }),
    });
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    lock.release();
  });

  it('a running pid whose start time is unknown is NOT taken over: START_LOCK_UNCONFIRMED', async () => {
    for (const [recorded, live] of [
      [null, 1_600_000_000_000],
      [1_600_000_000_000, null],
    ] as const) {
      const dir = newDir();
      const h = holder({ startedAt: recorded });
      const path = plant(dir, h);
      const err = await refusal(
        acquireStartLock('up', {
          dir,
          probes: probes({ [h.pid]: { running: true, startedAt: live } }),
        }),
      );
      expect(err.code).toBe('START_LOCK_UNCONFIRMED');
      expect(err.message).toContain(path);
      expect(readHolder(path)?.nonce).toBe(h.nonce);
    }
  });

  it('a file that says nothing readable: START_LOCK_UNREADABLE, left as it is', async () => {
    const dir = newDir();
    const path = join(dir, START_LOCK_FILE);
    writeFileSync(path, '{"pid":');
    const err = await refusal(acquireStartLock('up', { dir, probes: probes() }));
    expect(err.code).toBe('START_LOCK_UNREADABLE');
    expect(readFileSync(path, 'utf-8')).toBe('{"pid":');
  });

  it('release never removes a file another holder wrote', async () => {
    const dir = newDir();
    const lock = await acquireStartLock('up', { dir, probes: probes() });
    const other = holder({ nonce: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    plant(dir, other);
    lock.release();
    expect(readHolder(lock.path)?.nonce).toBe(other.nonce);
  });

  it('two starts finding the same dead holder: one takes the lock, the other stops', async () => {
    for (let i = 0; i < 20; i++) {
      const dir = newDir();
      const h = holder();
      plant(dir, h);
      const results = await Promise.allSettled([
        acquireStartLock('up', { dir, probes: probes() }),
        acquireStartLock('up', { dir, probes: probes() }),
      ]);
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(StartLockError);
      expect(((lost[0] as PromiseRejectedResult).reason as StartLockError).code).toBe(
        'START_LOCK_HELD',
      );
      const lock = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireStartLock>>>)
        .value;
      expect(readHolder(lock.path)?.pid).toBe(process.pid);
      lock.release();
      expect(existsSync(lock.path)).toBe(false);
    }
  });

  it('a takeover cut short by its own death is finished by the next start', async () => {
    const dir = newDir();
    const dead = holder();
    const path = plant(dir, dead);
    const deadTaker = holder({ pid: 434343, nonce: 'cccccccccccccccccccccccccccccccc' });
    plant(dir, deadTaker, `${START_LOCK_FILE}.takeover-${dead.nonce}`);
    const lock = await acquireStartLock('up', { dir, probes: probes() });
    expect(lock.tookOver?.nonce).toBe(dead.nonce);
    expect(readHolder(path)?.pid).toBe(process.pid);
    expect(existsSync(`${path}.takeover-${dead.nonce}`)).toBe(false);
    lock.release();
  });
});

describe('the start lock with the real OS probes @cap:installer-et-demarrer/moteur', () => {
  const cliDir = fileURLToPath(new URL('../..', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/hold-start-lock.fixture.ts', import.meta.url));

  function holdIn(dir: string, mode: 'hold' | 'exit') {
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, dir, mode], {
      cwd: cliDir,
      env: { ...process.env, NODALAI_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stderr.on('data', (b: Buffer) => (output += b.toString()));
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    const held = new Promise<string>((resolve) => {
      child.stdout.on('data', (b: Buffer) => {
        output += b.toString();
        if (/HELD \d+|REFUSED \S+/.test(output)) resolve(output);
      });
      void exited.then(() => resolve(output));
    });
    return { child, held, exited };
  }

  function killHard(pid: number): void {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  }

  it('held by a live process: refused; killed outright: taken over by the next start', async () => {
    const dir = newDir();
    const holderProcess = holdIn(dir, 'hold');
    try {
      expect(await holderProcess.held).toContain(`HELD ${holderProcess.child.pid}`);
      const err = await refusal(acquireStartLock('up', { dir }));
      expect(err.code).toBe('START_LOCK_HELD');
      expect(err.message).toContain(`pid ${holderProcess.child.pid}`);
    } finally {
      killHard(holderProcess.child.pid!);
      await holderProcess.exited;
    }
    // Killed outright: nothing released the file.
    expect(readHolder(join(dir, START_LOCK_FILE))?.pid).toBe(holderProcess.child.pid);
    const lock = await acquireStartLock('up', { dir });
    expect(lock.tookOver?.pid).toBe(holderProcess.child.pid);
    expect(readHolder(lock.path)?.pid).toBe(process.pid);
    lock.release();
  }, 60_000);

  it('a holder leaving through process.exit releases the lock itself', async () => {
    const dir = newDir();
    const run = holdIn(dir, 'exit');
    expect(await run.held).toContain('HELD');
    expect(await run.exited).toBe(0);
    expect(existsSync(join(dir, START_LOCK_FILE))).toBe(false);
  }, 60_000);
});
