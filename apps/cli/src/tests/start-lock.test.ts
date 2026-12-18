// start-lock.test.ts — one start at a time, per Nodal folder.
//
// The lock file is real (a temporary folder); the two OS questions about a
// holder (is the pid running, which birth mark does it carry) are given by the test, so
// every verdict is reached on every platform. The last block takes the lock in
// real child processes with the real OS probes: kept alive, ended through
// process.exit, and killed outright.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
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

const MY_BIRTH = 'test:me';
/** This process runs and carries MY_BIRTH; `others` say what other pids are. */
function probes(others: Record<number, { running: boolean; birth: string | null }> = {}) {
  return {
    isRunning: (pid: number) => (pid === process.pid ? true : (others[pid]?.running ?? false)),
    birthMark: async (pid: number) =>
      pid === process.pid ? MY_BIRTH : (others[pid]?.birth ?? null),
  } satisfies HolderProbes;
}

function holder(over: Partial<StartLockHolder> = {}): StartLockHolder {
  return {
    pid: 424242,
    birth: 'test:holder',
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
    expect(judgeHolder(holder(), { running: false, birth: null }).state).toBe('gone');
  });
  it('a running pid carrying another birth mark is gone (a recycled pid)', () => {
    for (const other of ['test:other', 'test:holder ', 'test:holde', 'TEST:HOLDER']) {
      expect(judgeHolder(holder(), { running: true, birth: other }).state).toBe('gone');
    }
  });
  it('a running pid carrying the recorded birth mark is alive: equality, not closeness', () => {
    const h = holder({ birth: 'linux:0b1e2c3d-boot:123456' });
    expect(judgeHolder(h, { running: true, birth: 'linux:0b1e2c3d-boot:123456' }).state).toBe(
      'alive',
    );
    expect(judgeHolder(h, { running: true, birth: 'linux:0b1e2c3d-boot:123457' }).state).toBe(
      'gone',
    );
  });
  it('a running pid with no recorded birth mark, or none readable, is unknown, never gone', () => {
    expect(judgeHolder(holder({ birth: null }), { running: true, birth: 'test:x' }).state).toBe(
      'unknown',
    );
    expect(judgeHolder(holder(), { running: true, birth: null }).state).toBe('unknown');
  });
});

describe('acquireStartLock @cap:installer-et-demarrer/moteur', () => {
  it('writes who holds it, and release removes it', async () => {
    const dir = newDir();
    const lock = await acquireStartLock('up', { dir, probes: probes() });
    const written = readHolder(lock.path);
    expect(written).toMatchObject({ pid: process.pid, birth: MY_BIRTH, command: 'up' });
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
        probes: probes({ [h.pid]: { running: true, birth: h.birth } }),
      }),
    );
    expect(err.code).toBe('START_LOCK_HELD');
    expect(err.message).toContain(`pid ${h.pid}`);
    // It names the folder, and says only what is true of it.
    expect(err.message).toContain(`the Nodal folder ${dir}`);
    expect(err.message).toContain(`This command wrote nothing in ${dir}.`);
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('a file-system failure on the lock itself is named, with the file and its cause', async () => {
    const dir = join(newDir(), 'not-there');
    const err = await refusal(acquireStartLock('up', { dir, probes: probes() }));
    expect(err.code).toBe('START_LOCK_FAILED');
    expect(err.message).toContain(join(dir, START_LOCK_FILE));
    expect(err.message).toContain('ENOENT');
    expect(existsSync(dir)).toBe(false);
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

  it('a holder whose pid now runs another process (another birth mark) is taken over', async () => {
    const dir = newDir();
    const h = holder();
    plant(dir, h);
    const lock = await acquireStartLock('up', {
      dir,
      probes: probes({ [h.pid]: { running: true, birth: 'test:someone-else' } }),
    });
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    lock.release();
  });

  it('a running pid whose birth mark is unknown is NOT taken over: START_LOCK_UNCONFIRMED', async () => {
    for (const [recorded, live] of [
      [null, 'test:holder'],
      ['test:holder', null],
    ] as const) {
      const dir = newDir();
      const h = holder({ birth: recorded });
      const path = plant(dir, h);
      const err = await refusal(
        acquireStartLock('up', {
          dir,
          probes: probes({ [h.pid]: { running: true, birth: live } }),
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

  it('held by a live process: refused; killed outright: taken over by the next start', async () => {
    const dir = newDir();
    const holderProcess = holdIn(dir, 'hold');
    try {
      expect(await holderProcess.held).toContain(`HELD ${holderProcess.child.pid}`);
      const err = await refusal(acquireStartLock('up', { dir }));
      expect(err.code).toBe('START_LOCK_HELD');
      expect(err.message).toContain(`pid ${holderProcess.child.pid}`);
    } finally {
      // Outright, through the handle we hold (#841): no exit hook runs.
      holderProcess.child.kill('SIGKILL');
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
