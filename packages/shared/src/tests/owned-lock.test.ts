// owned-lock.test.ts — a lock file whose holder is known.
//
// The lock files are real (a temporary folder). The OS questions about a
// holder (is its pid running, which birth mark does it carry) are given by the
// test in most cases, so every verdict is reached on every platform, by both
// forms (synchronous and asynchronous). The last blocks ask the real OS, with
// a real child process as the holder.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  OwnedLockError,
  birthMark,
  birthMarkSync,
  judgeHolder,
  linuxBirthMark,
  ownBirthMark,
  ownBirthMarkSync,
  parseDarwinBirth,
  parseWindowsBirth,
  readLockHolder,
  takeOwnedLock,
  takeOwnedLockSync,
  type LockHolder,
  type OwnedLock,
  type OwnedLockOptions,
} from '../owned-lock';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const root = mkdtempSync(join(tmpdir(), 'nodal-owned-lock-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function newDir(): string {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  return dir;
}

const MY_BIRTH = 'test:me';
type Others = Record<number, { running: boolean; birth: string | null }>;

function holder(over: Partial<LockHolder> = {}): LockHolder {
  return {
    pid: 424242,
    birth: 'test:holder',
    nonce: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    purpose: 'a test holder',
    since: '2026-12-18T08:00:00.000Z',
    ...over,
  };
}

function plant(dir: string, h: LockHolder, name = 'x.lock'): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(h));
  return path;
}

/** The two forms behind one signature, so every case runs on both. */
interface Form {
  name: string;
  take(
    path: string,
    others?: Others,
    opts?: Partial<OwnedLockOptions> & {
      onTakeover?: (dead: LockHolder) => void | Promise<void>;
      /** Reads a mark in place of `others`, given the time the take allows it. */
      readMark?: (pid: number) => string | null;
    },
  ): Promise<OwnedLock>;
}

const isRunning = (others: Others) => (pid: number) =>
  pid === process.pid ? true : (others[pid]?.running ?? false);
const markOf = (others: Others) => (pid: number) =>
  pid === process.pid ? MY_BIRTH : (others[pid]?.birth ?? null);

// THE CLOCK A WAITING TAKE READS IS THE TEST'S (#1290). A wait (`waitMs`) is
// bounded by `Date.now()`, and on a shared runner one attempt can outlast a
// 100 ms wait on its own: the take then answered before the case under test
// was reached, twice in CI. So a test that passes `waitMs` first takes the
// clock (`testClock()`), and the forms below refuse a wait without it. Only
// `Date` is replaced: the pauses between tries stay real, a few ms each, and
// move nothing. The clock moves when a probe answers, QUESTION_MS per
// question, or by what the test spends for a slow answer. How long the runner
// takes changes no verdict.
const QUESTION_MS = 10;
function testClock(): { spend(ms: number): void } {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-20T00:00:00.000Z') });
  return { spend: (ms) => vi.setSystemTime(Date.now() + ms) };
}
afterEach(() => {
  vi.useRealTimers();
});

/** A question the take asks the OS: it costs QUESTION_MS on the test's clock. */
function asked<T>(answer: () => T): T {
  if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + QUESTION_MS);
  return answer();
}

function clockTaken(opts: Partial<OwnedLockOptions>): void {
  if (opts.waitMs && !vi.isFakeTimers()) {
    throw new Error('A test that passes waitMs takes the clock first: testClock() (#1290).');
  }
}

const forms: Form[] = [
  {
    name: 'takeOwnedLockSync',
    take: async (path, others = {}, opts = {}) => {
      clockTaken(opts);
      return takeOwnedLockSync(path, {
        purpose: 'a test',
        ...opts,
        probes: {
          isRunning: (pid) => asked(() => isRunning(others)(pid)),
          birthMark: (pid) => asked(() => (opts.readMark ?? markOf(others))(pid)),
          ownBirth: () => MY_BIRTH,
        },
        hooks: { takeoverHeld: (dead) => void opts.onTakeover?.(dead) },
      });
    },
  },
  {
    name: 'takeOwnedLock',
    take: async (path, others = {}, opts = {}) => {
      clockTaken(opts);
      return takeOwnedLock(path, {
        purpose: 'a test',
        ...opts,
        probes: {
          isRunning: (pid) => asked(() => isRunning(others)(pid)),
          birthMark: async (pid) => asked(() => (opts.readMark ?? markOf(others))(pid)),
          ownBirth: async () => MY_BIRTH,
        },
        hooks: { takeoverHeld: (dead) => opts.onTakeover?.(dead) },
      });
    },
  },
];

async function refusal(p: Promise<unknown>): Promise<OwnedLockError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof OwnedLockError) return err;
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
  it('a running pid carrying the recorded mark is alive: equality, not closeness', () => {
    const h = holder({ birth: 'linux:0b1e2c3d-boot:123456' });
    expect(judgeHolder(h, { running: true, birth: 'linux:0b1e2c3d-boot:123456' }).state).toBe(
      'alive',
    );
    expect(judgeHolder(h, { running: true, birth: 'linux:0b1e2c3d-boot:123457' }).state).toBe(
      'gone',
    );
  });
  it('a running pid with no recorded mark, or none readable, is unknown, never gone', () => {
    expect(judgeHolder(holder({ birth: null }), { running: true, birth: 'test:x' }).state).toBe(
      'unknown',
    );
    expect(judgeHolder(holder(), { running: true, birth: null }).state).toBe('unknown');
  });
});

describe('birth marks @cap:installer-et-demarrer/moteur', () => {
  const BOOT = '0b1e2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
  const procFiles =
    (stat: string, boot = BOOT) =>
    (path: string): string => {
      if (path === '/proc/4242/stat') return stat;
      if (path === '/proc/sys/kernel/random/boot_id') return `${boot}\n`;
      throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
    };
  const after = (starttime: string) =>
    `S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${starttime} 1000 100 ` +
    '18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0';

  it('Linux: boot id and starttime ticks as the kernel keeps them, whatever the name holds', () => {
    expect(linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`))).toBe(
      `linux:${BOOT}:987654`,
    );
    expect(linuxBirthMark(4242, procFiles(`4242 (a) b (c) ${after('987654')}`))).toBe(
      `linux:${BOOT}:987654`,
    );
    expect(
      linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`, BOOT.replace('0b', 'ff'))),
    ).not.toBe(`linux:${BOOT}:987654`);
    expect(linuxBirthMark(4242, procFiles('4242 (node) S 1'))).toBeNull();
    expect(linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`, ''))).toBeNull();
  });

  it('Windows and macOS: one exact value, or null', () => {
    expect(parseWindowsBirth('134420637718409760\r\n')).toBe('win32:134420637718409760');
    expect(parseWindowsBirth('Exception calling "GetProcessById"')).toBeNull();
    expect(parseDarwinBirth('Fri Dec  8 10:32:01 2026\n')).toBe('darwin:Fri Dec 8 10:32:01 2026');
    expect(parseDarwinBirth('')).toBeNull();
  });

  it.skipIf(!['linux', 'win32', 'darwin'].includes(process.platform))(
    'on this system: one process one mark, by both forms; another process another; none once ended',
    async () => {
      const mine = birthMarkSync(process.pid);
      expect(mine).not.toBeNull();
      expect(await birthMark(process.pid)).toBe(mine);
      expect(ownBirthMarkSync()).toBe(mine);
      expect(await ownBirthMark()).toBe(mine);

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      try {
        const theirs = await birthMark(child.pid!);
        expect(theirs).not.toBeNull();
        expect(theirs).not.toBe(mine);
        expect(birthMarkSync(child.pid!)).toBe(theirs);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
      expect(await birthMark(child.pid!)).toBeNull();
    },
    60_000,
  );
});

describe.each(forms)('$name @cap:installer-et-demarrer/moteur', (form) => {
  it('writes who holds it, and release removes it', async () => {
    const path = join(newDir(), 'x.lock');
    const lock = await form.take(path);
    expect(readLockHolder(path)).toMatchObject({
      pid: process.pid,
      birth: MY_BIRTH,
      purpose: 'a test',
    });
    expect(lock.holder.nonce).toBe(readLockHolder(path)?.nonce);
    expect(lock.tookOver).toBeNull();
    lock.release();
    expect(existsSync(path)).toBe(false);
    lock.release(); // idempotent
  });

  it('a live holder: LOCK_HELD naming it and the file, which is left untouched', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    const before = readFileSync(path, 'utf-8');
    const err = await refusal(form.take(path, { [h.pid]: { running: true, birth: h.birth } }));
    expect(err.code).toBe('LOCK_HELD');
    expect(err.path).toBe(path);
    expect(err.holder?.nonce).toBe(h.nonce);
    expect(err.message).toContain(`${path} is held by a test holder (pid ${h.pid}`);
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('waits a bounded time for a live holder, then says how long', async () => {
    testClock();
    const h = holder();
    const path = plant(newDir(), h);
    const started = Date.now();
    const err = await refusal(
      form.take(path, { [h.pid]: { running: true, birth: h.birth } }, { waitMs: 150 }),
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(err.code).toBe('LOCK_HELD');
    expect(err.message).toContain('It was still held after 150 ms.');
  });

  it('a holder that ends while it is waited for: the lock is taken within the wait', async () => {
    testClock();
    const h = holder();
    const path = plant(newDir(), h);
    // Read at each question, so the synchronous form (which blocks the thread
    // while it waits) sees the end too.
    const endsAt = Date.now() + 60;
    const others: Others = {
      get [h.pid]() {
        return Date.now() < endsAt
          ? { running: true, birth: h.birth }
          : { running: false, birth: null };
      },
    };
    const lock = await form.take(path, others, { waitMs: 5_000 });
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    expect(readLockHolder(path)?.nonce).toBe(lock.holder.nonce);
    lock.release();
  });

  it('a file-system failure on the lock itself is LOCK_FAILED, with the file and its cause', async () => {
    const path = join(newDir(), 'not-there', 'x.lock');
    const err = await refusal(form.take(path));
    expect(err.code).toBe('LOCK_FAILED');
    expect(err.message).toContain(path);
    expect(err.message).toContain('ENOENT');
  });

  it('a holder whose pid no longer runs is taken over, and said', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    const lock = await form.take(path);
    expect(lock.tookOver).toEqual(h);
    expect(readLockHolder(path)?.pid).toBe(process.pid);
    expect(existsSync(`${path}.takeover-${h.nonce}`)).toBe(false);
    lock.release();
  });

  it('a holder whose pid now carries another birth mark is taken over', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    const lock = await form.take(path, { [h.pid]: { running: true, birth: 'test:someone-else' } });
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    lock.release();
  });

  it('a running pid whose mark is unknown is NOT taken over: LOCK_UNCONFIRMED, never waited for', async () => {
    testClock();
    for (const [recorded, live] of [
      [null, 'test:holder'],
      ['test:holder', null],
    ] as const) {
      const h = holder({ birth: recorded });
      const path = plant(newDir(), h);
      // The holder is alive for the three questions one attempt asks about it
      // (is it running, its mark, is it still running after the reading), and
      // has ended for any question after: a take that tried again would see
      // it gone and take the lock over. Judged on what was asked, never on
      // the clock.
      let asked = 0;
      const others: Others = {
        get [h.pid]() {
          return ++asked <= 3 ? { running: true, birth: live } : { running: false, birth: null };
        },
      };
      const err = await refusal(form.take(path, others, { waitMs: 2_000 }));
      expect(err.code).toBe('LOCK_UNCONFIRMED');
      expect(err.message).not.toContain('It was still held after');
      expect(err.message).toContain(path);
      expect(readLockHolder(path)?.nonce).toBe(h.nonce);
      expect(asked).toBe(3);
    }
  });

  // A release is done once the file is no longer this holder's, and not
  // before: a removal that fails keeps the lock held, and tries again.
  it('a release that fails keeps the lock held and its exit hook armed; the next release removes it', async () => {
    const path = join(newDir(), 'x.lock');
    const lock = await form.take(path);
    const ours = readFileSync(path, 'utf-8');
    // The file cannot be read nor removed: a folder stands where it was.
    rmSync(path);
    mkdirSync(path);
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      lock.release();
    } finally {
      process.stderr.write = write;
    }
    expect(written.join('')).toContain(`LOCK_NOT_RELEASED ${path}:`);
    expect(written.join('')).toContain('this process still holds it');
    expect(process.listeners('exit')).toContain(lock.release);
    // The cause passes: the file is ours again, as it was.
    rmSync(path, { recursive: true });
    writeFileSync(path, ours);
    lock.release();
    expect(existsSync(path)).toBe(false);
    expect(process.listeners('exit')).not.toContain(lock.release);
  });

  it('a file that says nothing readable at release: left as it is, the lock released, the next take says LOCK_UNREADABLE', async () => {
    const path = join(newDir(), 'x.lock');
    const lock = await form.take(path);
    writeFileSync(path, 'not a holder');
    lock.release();
    expect(readFileSync(path, 'utf-8')).toBe('not a holder');
    expect(process.listeners('exit')).not.toContain(lock.release);
    const err = await refusal(form.take(path));
    expect(err.code).toBe('LOCK_UNREADABLE');
    expect(err.message).toContain(
      `${path} does not say who holds it. If no process holds it, delete that file.`,
    );
    expect(readFileSync(path, 'utf-8')).toBe('not a holder');
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: another program holding the lock file a moment delays the release, never fails it',
    async () => {
      const dir = newDir();
      const path = join(dir, 'x.lock');
      const lock = await form.take(path);
      const marker = join(dir, 'held');
      // Another process opens the lock file alone (share mode none) for 600 ms.
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const fs=require('fs');const fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|0x10000000);` +
            `fs.writeFileSync(process.argv[2],'');setTimeout(()=>fs.closeSync(fd),600);`,
          path,
          marker,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 20));
      expect(() => readFileSync(path)).toThrow(/EPERM|EBUSY|EACCES/);
      lock.release();
      await exited;
      expect(existsSync(path)).toBe(false);
      expect(process.listeners('exit')).not.toContain(lock.release);
    },
    20_000,
  );

  // The verdict is given on what is true AFTER the reading of the mark, which
  // takes time (a PowerShell run on Windows): never on what was true before.
  it('a holder that ends while its mark is read: taken over, not LOCK_UNCONFIRMED', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    let ended = false;
    const others: Others = {
      get [h.pid]() {
        return ended
          ? { running: false, birth: null }
          : {
              running: true,
              // The reading finds the process gone: nothing to read.
              get birth() {
                ended = true;
                return null;
              },
            };
      },
    };
    const lock = await form.take(path, others);
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    expect(readLockHolder(path)?.nonce).toBe(lock.holder.nonce);
    lock.release();
  });

  it('a holder that releases while its mark is read: the lock is taken, nothing taken over', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    const others: Others = {
      [h.pid]: {
        running: true,
        get birth() {
          rmSync(path); // its release, during the reading
          return null;
        },
      },
    };
    const lock = await form.take(path, others);
    expect(lock.tookOver).toBeNull();
    expect(readLockHolder(path)?.nonce).toBe(lock.holder.nonce);
    lock.release();
  });

  // Every reading of a mark gets its whole bound, during the wait as before
  // it: what it answers is the answer, never read from the clock.
  it('a new holder met late in the wait, whose mark cannot be read: LOCK_UNCONFIRMED, with what to do', async () => {
    const clock = testClock();
    const first = holder();
    const second = holder({ pid: 434343, birth: 'test:second', nonce: 'd'.repeat(32) });
    const path = plant(newDir(), first);
    let asked = 0;
    const others: Others = {
      get [first.pid]() {
        // Three questions in the first attempt (is it running, its mark, is it
        // still running): at the last one, the first holder releases and a
        // second one takes the lock, met by the next try, in the wait.
        if (++asked === 3) writeFileSync(path, JSON.stringify(second));
        return { running: true, birth: first.birth };
      },
      [second.pid]: { running: true, birth: null },
    };
    // The second holder's mark takes 150 ms of the test's clock to answer that
    // it cannot be read (a slow PowerShell), longer than the whole wait: a
    // late answer is still the answer.
    const readMark = (pid: number): string | null => {
      if (pid === second.pid) clock.spend(150);
      return markOf(others)(pid);
    };
    const err = await refusal(form.take(path, others, { waitMs: 100, readMark }));
    expect(err.code).toBe('LOCK_UNCONFIRMED');
    expect(asked).toBe(3);
    expect(err.message).toContain(`${path} is held by a test holder (since ${second.since}):`);
    expect(err.message).toContain('If no such process is running, delete that file.');
    expect(readLockHolder(path)?.nonce).toBe(second.nonce);
  });

  // #1290: how long an attempt takes on the runner is not a verdict. The first
  // attempt is slowed here, on purpose, past the whole wait: its reading of
  // the holder's mark blocks the thread 250 ms, as a busy runner or a slow
  // PowerShell does. The holder ends right after that attempt. The take reads
  // the test's clock, where that attempt cost its three questions: it tries
  // again within the wait, finds the holder gone, and takes the lock over.
  it('a first attempt slowed on the runner past the wait: the take still tries again within it', async () => {
    testClock();
    const h = holder();
    const path = plant(newDir(), h);
    let asked = 0;
    const others: Others = {
      get [h.pid]() {
        return ++asked <= 3 ? { running: true, birth: h.birth } : { running: false, birth: null };
      },
    };
    const readMark = (pid: number): string | null => {
      if (pid === h.pid) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      return markOf(others)(pid);
    };
    const lock = await form.take(path, others, { waitMs: 100, readMark });
    expect(asked).toBe(4);
    expect(lock.tookOver?.nonce).toBe(h.nonce);
    expect(readLockHolder(path)?.nonce).toBe(lock.holder.nonce);
    lock.release();
  });

  // After the wait, one last try: a lock released during the last pause is
  // taken. The holder's last answer in the first attempt brings the test's
  // clock to 1 ms before the end of the wait, so the pause is cut to that 1 ms
  // (a 60 s `pollMs` would block the test past its timeout), and the try
  // after it, as the wait ends, is the last one.
  it('the last try, as the wait ends, takes a lock released during the wait', async () => {
    const clock = testClock();
    const h = holder();
    const path = plant(newDir(), h);
    const started = Date.now();
    let asked = 0;
    const others: Others = {
      get [h.pid]() {
        // Its last question in the first attempt (is it still running, after
        // its mark is read and the file read again): the holder releases.
        if (++asked === 3) {
          rmSync(path);
          clock.spend(started + 999 - Date.now());
        }
        return { running: true, birth: h.birth };
      },
    };
    const lock = await form.take(path, others, { waitMs: 1_000, pollMs: 60_000 });
    expect(Date.now() - started).toBe(999);
    expect(lock.tookOver).toBeNull();
    expect(readLockHolder(path)?.nonce).toBe(lock.holder.nonce);
    expect(asked).toBe(3);
    lock.release();
  });

  it('a holder’s mark is read once per take: a mark that changes during the wait makes it wait, never take over', async () => {
    testClock();
    const h = holder();
    const path = plant(newDir(), h);
    let reads = 0;
    const others: Others = {
      [h.pid]: {
        running: true,
        // First reading: the recorded mark. Any later one: another process's.
        get birth() {
          return reads++ === 0 ? h.birth : 'test:someone-else';
        },
      },
    };
    const err = await refusal(form.take(path, others, { waitMs: 150 }));
    expect(err.code).toBe('LOCK_HELD');
    expect(err.message).toContain('It was still held after 150 ms.');
    expect(readLockHolder(path)?.nonce).toBe(h.nonce);
  });

  it('a file that says nothing readable: LOCK_UNREADABLE, left as it is', async () => {
    const path = join(newDir(), 'x.lock');
    writeFileSync(path, '{"pid":');
    const err = await refusal(form.take(path));
    expect(err.code).toBe('LOCK_UNREADABLE');
    expect(readFileSync(path, 'utf-8')).toBe('{"pid":');
  });

  it('release never removes a file another holder wrote', async () => {
    const dir = newDir();
    const lock = await form.take(join(dir, 'x.lock'));
    const other = holder({ nonce: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    plant(dir, other);
    lock.release();
    expect(readLockHolder(lock.path)?.nonce).toBe(other.nonce);
  });

  it('a takeover cut short by its own death is finished by the next taker', async () => {
    const dir = newDir();
    const dead = holder();
    const path = plant(dir, dead);
    plant(dir, holder({ pid: 434343, nonce: 'c'.repeat(32) }), `x.lock.takeover-${dead.nonce}`);
    const lock = await form.take(path);
    expect(lock.tookOver?.nonce).toBe(dead.nonce);
    expect(readLockHolder(path)?.pid).toBe(process.pid);
    expect(existsSync(`${path}.takeover-${dead.nonce}`)).toBe(false);
    lock.release();
  });

  // Two takers find the same dead holder. The first is stopped at the exact
  // point where it holds the right to remove that holder's file and has not
  // removed it yet (a barrier, not a wait), and the second runs to its end
  // there. Without the takeover's own lock, the second would remove the dead
  // holder's file, take the lock, and the first would then find it taken.
  it('two takers on one dead holder: the one taking it over wins, the other is told so', async () => {
    const dead = holder();
    const path = plant(newDir(), dead);
    // The second taker is started inside the first one's stop: the synchronous
    // form runs it there to its end; the asynchronous one is awaited there.
    let secondRun: Promise<OwnedLock | OwnedLockError> | null = null;
    const first = await form.take(
      path,
      {},
      {
        onTakeover: async () => {
          secondRun = form.take(path).catch((e: unknown) => e as OwnedLockError);
          await secondRun;
        },
      },
    );
    const second = await secondRun;
    expect(second).toBeInstanceOf(OwnedLockError);
    const err = second as unknown as OwnedLockError;
    expect(err.code).toBe('LOCK_HELD');
    expect(err.message).toContain(`${path} is being taken over by a test (pid ${process.pid})`);
    expect(first.tookOver?.nonce).toBe(dead.nonce);
    expect(readLockHolder(path)?.nonce).toBe(first.holder.nonce);
    expect(existsSync(`${path}.takeover-${dead.nonce}`)).toBe(false);
    first.release();
    expect(existsSync(path)).toBe(false);
  });
});

describe('with the real OS probes, a real process as the holder @cap:installer-et-demarrer/moteur', () => {
  // The fact every takeover rests on: the mark a process writes for ITSELF
  // when it takes a lock is the mark another process reads for it. Here a
  // real process takes the lock with the real probes, and this one reads its
  // mark; run on every system the CI runs (Linux, Windows).
  it.skipIf(!['linux', 'win32', 'darwin'].includes(process.platform))(
    'a live holder writes the mark another process reads for it: refused by both forms; killed outright: taken over',
    async () => {
      const path = join(newDir(), 'x.lock');
      // tsx is not a dependency of this package; the CLI's is used to run
      // the fixture (the real owned-lock.ts) in a child process.
      const tsx = pathToFileURL(
        createRequire(join(repoRoot, 'apps', 'cli', 'package.json')).resolve('tsx'),
      ).href;
      const child = spawn(
        process.execPath,
        ['--import', tsx, join(here, 'fixtures', 'hold-owned-lock.fixture.ts'), path],
        { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
      );
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout!.once('data', () => resolve());
          child.once('exit', (code) => reject(new Error(`the holder exited (${code})`)));
        });
        const written = readLockHolder(path);
        expect(written?.pid).toBe(child.pid);
        expect(written?.birth).not.toBeNull();
        expect(birthMarkSync(child.pid!)).toBe(written!.birth);
        expect(await birthMark(child.pid!)).toBe(written!.birth);
        const sync = await refusal(
          Promise.resolve().then(() => takeOwnedLockSync(path, { purpose: 't' })),
        );
        const async_ = await refusal(takeOwnedLock(path, { purpose: 't' }));
        for (const err of [sync, async_]) {
          expect(err.code).toBe('LOCK_HELD');
          expect(err.message).toContain(`a real holder (pid ${child.pid}`);
        }
      } finally {
        // Outright, through the handle we hold (#841).
        child.kill('SIGKILL');
        await exited;
      }
      const lock = takeOwnedLockSync(path, { purpose: 't' });
      expect(lock.tookOver?.pid).toBe(child.pid);
      expect(readLockHolder(path)).toMatchObject({
        pid: process.pid,
        birth: birthMarkSync(process.pid),
      });
      lock.release();
    },
    60_000,
  );
});
