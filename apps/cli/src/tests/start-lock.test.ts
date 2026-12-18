// start-lock.test.ts — one start at a time, per Nodal folder.
//
// What is particular to the START lock: where it lives, what a refused start
// says (the folder, that it wrote nothing), and that it is held by real
// processes across their life. The lock itself, every verdict on a holder,
// both forms and the takeover window, are proven in
// packages/shared/src/tests/owned-lock.test.ts.
//
// The lock file is real (a temporary folder); the OS questions about a holder
// are given by the test, and so is the answer of the permission reader (the
// shared fake of test-kit: private, unless a test sets a refusal). The last
// block takes the lock in real child processes with the real OS probes and the
// real reader: kept alive, ended through process.exit, and killed outright.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readLockHolder as readHolder,
  type LockHolder,
  type LockProbes,
} from '@nodal-agents/shared/owned-lock';
import { NodalHomeNotPrivateError } from '@nodal-agents/shared/nodal-instances';
import { START_LOCK_FILE, StartLockError, acquireStartLock } from '../lib/start-lock.ts';

const privacy = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(
    await importOriginal<typeof import('@nodal-agents/shared/private-folder')>(),
    privacy,
  );
});
beforeEach(() => {
  privacy.refusal = null;
});

/** The environment that names `dir` as the Nodal folder, and nothing else. */
const at = (dir: string) => ({ NODALAI_HOME: dir });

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
    ownBirth: async () => MY_BIRTH,
  } satisfies LockProbes;
}

function holder(over: Partial<LockHolder> = {}): LockHolder {
  return {
    pid: 424242,
    birth: 'test:holder',
    nonce: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    purpose: 'nodal-agents up',
    since: '2026-12-18T08:00:00.000Z',
    ...over,
  };
}

function plant(dir: string, h: LockHolder, name = START_LOCK_FILE): string {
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

describe('acquireStartLock @cap:installer-et-demarrer/moteur', () => {
  it('writes who holds it, and release removes it', async () => {
    const dir = newDir();
    const lock = await acquireStartLock('up', { env: at(dir), probes: probes() });
    const written = readHolder(lock.path);
    expect(written).toMatchObject({
      pid: process.pid,
      birth: MY_BIRTH,
      purpose: 'nodal-agents up',
    });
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
        env: at(dir),
        probes: probes({ [h.pid]: { running: true, birth: h.birth } }),
      }),
    );
    expect(err.code).toBe('START_LOCK_HELD');
    expect(err.message).toContain(`another \`nodal-agents up\` (pid ${h.pid}`);
    // It names the folder, and says only what is true of it.
    expect(err.message).toContain(`the Nodal folder ${dir}`);
    expect(err.message).toContain(`This command wrote nothing in ${dir}.`);
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('a missing folder is created before its lock is taken', async () => {
    const dir = join(newDir(), 'not-there');
    const lock = await acquireStartLock('up', { env: at(dir), probes: probes() });
    expect(lock.path).toBe(join(dir, START_LOCK_FILE));
    expect(readHolder(lock.path)?.pid).toBe(process.pid);
    lock.release();
  });

  it('a folder that cannot be created is named, and no lock is tried', async () => {
    const dir = join(newDir(), 'a-file');
    writeFileSync(dir, 'in the way');
    const err = await acquireStartLock('up', { env: at(dir), probes: probes() }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(StartLockError);
    expect((err as Error).message).toContain(`Nodal's home folder ${dir} cannot be created`);
    expect(readFileSync(dir, 'utf-8')).toBe('in the way');
  });

  // Nothing in the folder is read before it is known to be private: a lock
  // found in a folder other accounts can write was written by someone else.
  // The person reads the folder's refusal, not START_LOCK_HELD naming a
  // holder that may be planted, and the file is left as it is.
  for (const [what, content] of [
    ['a live holder', null],
    ['a file that says nothing readable', '{"pid":'],
  ] as const) {
    it(`a folder that cannot be private, holding ${what}: the folder's refusal, no lock read`, async () => {
      const dir = newDir();
      const h = holder();
      const path = content === null ? plant(dir, h) : join(dir, START_LOCK_FILE);
      if (content !== null) writeFileSync(path, content);
      const before = readFileSync(path, 'utf-8');
      privacy.refusal = 'its owner is another account';
      const err = await acquireStartLock('up', {
        env: at(dir),
        probes: probes({ [h.pid]: { running: true, birth: h.birth } }),
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
      expect((err as Error).message).toContain('its owner is another account');
      expect((err as Error).message).toContain('Nodal did not start');
      expect((err as Error).message).not.toContain('START_LOCK');
      expect(readFileSync(path, 'utf-8')).toBe(before);
    });
  }

  it('a holder whose pid no longer runs is taken over, and said', async () => {
    const dir = newDir();
    const h = holder();
    const path = plant(dir, h);
    const lock = await acquireStartLock('up', { env: at(dir), probes: probes() });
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
      env: at(dir),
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
          env: at(dir),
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
    const err = await refusal(acquireStartLock('up', { env: at(dir), probes: probes() }));
    expect(err.code).toBe('START_LOCK_UNREADABLE');
    expect(readFileSync(path, 'utf-8')).toBe('{"pid":');
  });

  it('release never removes a file another holder wrote', async () => {
    const dir = newDir();
    const lock = await acquireStartLock('up', { env: at(dir), probes: probes() });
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
        acquireStartLock('up', { env: at(dir), probes: probes() }),
        acquireStartLock('up', { env: at(dir), probes: probes() }),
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
    const lock = await acquireStartLock('up', { env: at(dir), probes: probes() });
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
      const err = await refusal(acquireStartLock('up', { env: at(dir) }));
      expect(err.code).toBe('START_LOCK_HELD');
      expect(err.message).toContain(`pid ${holderProcess.child.pid}`);
    } finally {
      // Outright, through the handle we hold (#841): no exit hook runs.
      holderProcess.child.kill('SIGKILL');
      await holderProcess.exited;
    }
    // Killed outright: nothing released the file.
    expect(readHolder(join(dir, START_LOCK_FILE))?.pid).toBe(holderProcess.child.pid);
    const lock = await acquireStartLock('up', { env: at(dir) });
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
