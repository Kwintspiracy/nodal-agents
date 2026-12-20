// owned-lock.test.ts — a lock file whose holder is known.
//
// The lock files are real (a temporary folder). The OS questions about a
// holder (is its pid running, which birth mark does it carry) are given by the
// test in most cases, so every verdict is reached on every platform, by both
// forms (synchronous and asynchronous). The last blocks ask the real OS, with
// a real child process as the holder.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { untilAnswered } from '@nodal-agents/test-kit';
import {
  OwnedLockError,
  PROBE_TIMEOUT_MS,
  birthMark,
  birthMarkSync,
  isPidRunning,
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
import { RENAME_RETRY_MS } from '../rename-with-retry';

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

/**
 * The real OS readings of a case share ONE budget: a reading that does not
 * answer in time (null, LOCK_UNCONFIRMED) is asked again, never asserted to
 * answer within the product's bound (#1330).
 *
 * The timeout of such a case is ONE addition, written below once:
 * untilAnswered starts no question once its budget is spent, so past it one
 * question at most is in flight; to it are added what the case does outside
 * its questions, and a margin for the processes it starts and kills. When a
 * budget is spent, the case fails naming what was never answered, never by
 * its timeout.
 */
const CASE_READ_BUDGET_MS = 30_000;
/** The holder fixture's budget for its own mark, given to it (argv). */
const HOLDER_READ_BUDGET_MS = 10_000;
/** One reading of a mark. */
const READ_MS = PROBE_TIMEOUT_MS;
/** A take: this process's own mark the first time, then the holder's (owned-lock.ts, THE BOUND OF A TAKE). */
const TAKE_MS = 2 * PROBE_TIMEOUT_MS;
/** A takeover on Windows: the ended holder's file, then the takeover lock read and removed, each retried up to RENAME_RETRY_MS. */
const TAKEOVER_MS = 3 * RENAME_RETRY_MS;
/** A release on Windows: the file read, then removed, each retried up to RENAME_RETRY_MS (owned-lock.ts, `held`). */
const RELEASE_MS = 2 * RENAME_RETRY_MS;
/** Starting, booting and killing a process on a loaded runner. */
const PROCESS_MARGIN_MS = 15_000;
/** Its questions, the last one in flight, the reading after the child ended. */
const ON_THIS_SYSTEM_TIMEOUT_MS = CASE_READ_BUDGET_MS + READ_MS + READ_MS + PROCESS_MARGIN_MS;
/**
 * The holder reading its own mark (its budget, its last reading in flight),
 * then the case's questions (the longest is a take), then the take that takes
 * over (its own mark is already kept, the ended holder's is not read), then
 * the release.
 */
const REAL_HOLDER_TIMEOUT_MS =
  HOLDER_READ_BUDGET_MS +
  READ_MS +
  CASE_READ_BUDGET_MS +
  TAKE_MS +
  TAKEOVER_MS +
  RELEASE_MS +
  PROCESS_MARGIN_MS;
function budgetOf(ms: number): () => number {
  const by = Date.now() + ms;
  return () => by - Date.now();
}
const unread = (mark: string | null): boolean => mark === null;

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
    },
  ): Promise<OwnedLock>;
}

const isRunning = (others: Others) => (pid: number) =>
  pid === process.pid ? true : (others[pid]?.running ?? false);
const markOf = (others: Others) => (pid: number) =>
  pid === process.pid ? MY_BIRTH : (others[pid]?.birth ?? null);

const forms: Form[] = [
  {
    name: 'takeOwnedLockSync',
    take: async (path, others = {}, opts = {}) =>
      takeOwnedLockSync(path, {
        purpose: 'a test',
        ...opts,
        probes: {
          isRunning: isRunning(others),
          birthMark: markOf(others),
          ownBirth: () => MY_BIRTH,
        },
        hooks: { takeoverHeld: (dead) => void opts.onTakeover?.(dead) },
      }),
  },
  {
    name: 'takeOwnedLock',
    take: (path, others = {}, opts = {}) =>
      takeOwnedLock(path, {
        purpose: 'a test',
        ...opts,
        probes: {
          isRunning: isRunning(others),
          birthMark: async (pid) => markOf(others)(pid),
          ownBirth: async () => MY_BIRTH,
        },
        hooks: { takeoverHeld: (dead) => opts.onTakeover?.(dead) },
      }),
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
  it('a pid that no longer runs is gone even while its ended process can still be read with the recorded mark', () => {
    expect(judgeHolder(holder(), { running: false, birth: 'test:holder' }).state).toBe('gone');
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
    'on this system: one process one mark, by both forms; another process another; once ended, its number no longer answers running with its mark, and the lock never judges it alive',
    async () => {
      // Each reading is asked again while it does not answer in time (null,
      // as the product says); any mark it gives is compared.
      const left = budgetOf(CASE_READ_BUDGET_MS);
      const mine = await untilAnswered(
        'this process, sync',
        () => birthMarkSync(process.pid),
        unread,
        left(),
      );
      expect(
        await untilAnswered('this process, async', () => birthMark(process.pid), unread, left()),
      ).toBe(mine);
      expect(await untilAnswered('own mark, sync', () => ownBirthMarkSync(), unread, left())).toBe(
        mine,
      );
      expect(await untilAnswered('own mark, async', () => ownBirthMark(), unread, left())).toBe(
        mine,
      );

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      let theirs: string | null = null;
      try {
        theirs = await untilAnswered(
          'the child, async',
          () => birthMark(child.pid!),
          unread,
          left(),
        );
        expect(theirs).not.toBe(mine);
        expect(
          await untilAnswered('the child, sync', () => birthMarkSync(child.pid!), unread, left()),
        ).toBe(theirs);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
      // Once ended, its number may name nothing, or another process (which
      // has another mark), or still read as the ended process: no system
      // promises which, nor how soon. What the lock needs holds in every
      // case: the number no longer answers "running, with ITS mark".
      const live = { running: isPidRunning(child.pid!), birth: await birthMark(child.pid!) };
      expect(live.running && live.birth === theirs).toBe(false);
      expect(judgeHolder(holder({ pid: child.pid!, birth: theirs }), live).state).not.toBe('alive');
    },
    ON_THIS_SYSTEM_TIMEOUT_MS,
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

  it('a live holder: LOCK_HELD at once, naming it and the file, which is left untouched', async () => {
    const h = holder();
    const path = plant(newDir(), h);
    const before = readFileSync(path, 'utf-8');
    // The holder is alive for the three questions one attempt asks about it
    // (is it running, its mark, is it still running after the reading), and
    // has ended for any question after: a take that looked again would see it
    // gone and take the lock over. One attempt, one verdict.
    let asked = 0;
    const others: Others = {
      get [h.pid]() {
        return ++asked <= 3 ? { running: true, birth: h.birth } : { running: false, birth: null };
      },
    };
    const err = await refusal(form.take(path, others));
    expect(asked).toBe(3);
    expect(err.code).toBe('LOCK_HELD');
    expect(err.path).toBe(path);
    expect(err.holder?.nonce).toBe(h.nonce);
    expect(err.message).toContain(`${path} is held by a test holder (pid ${h.pid}`);
    expect(readFileSync(path, 'utf-8')).toBe(before);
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

  it('a running pid whose mark is unknown is NOT taken over: LOCK_UNCONFIRMED, not looked at again', async () => {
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
      const err = await refusal(form.take(path, others));
      expect(err.code).toBe('LOCK_UNCONFIRMED');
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

  // The verdict is on the holder found AFTER the reading of the mark: one
  // replaced while its mark was read is not judged, and the new one is, on
  // its own questions.
  it('a new holder that takes the lock while the first one’s mark is read, whose own mark cannot be read: LOCK_UNCONFIRMED, naming it, with what to do', async () => {
    const first = holder();
    const second = holder({
      pid: 434343,
      birth: 'test:second',
      nonce: 'd'.repeat(32),
      since: '2026-12-18T09:00:00.000Z',
    });
    const path = plant(newDir(), first);
    let reads = 0;
    const others: Others = {
      [first.pid]: {
        running: true,
        // While its mark is read, the first holder releases and a second one
        // takes the lock.
        get birth() {
          reads++;
          writeFileSync(path, JSON.stringify(second));
          return first.birth;
        },
      },
      [second.pid]: { running: true, birth: null },
    };
    const err = await refusal(form.take(path, others));
    expect(reads).toBe(1);
    expect(err.code).toBe('LOCK_UNCONFIRMED');
    expect(err.holder?.nonce).toBe(second.nonce);
    expect(err.message).toContain(`${path} is held by a test holder (since ${second.since}):`);
    expect(err.message).toContain('If no such process is running, delete that file.');
    expect(readLockHolder(path)?.nonce).toBe(second.nonce);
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
        [
          '--import',
          tsx,
          join(here, 'fixtures', 'hold-owned-lock.fixture.ts'),
          path,
          String(HOLDER_READ_BUDGET_MS),
        ],
        { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
      );
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      let left = (): number => {
        throw new Error('a question asked before the holder took the lock');
      };
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout!.once('data', () => resolve());
          child.once('exit', (code) => reject(new Error(`the holder exited (${code})`)));
        });
        // The case's questions start here, after the holder's own.
        left = budgetOf(CASE_READ_BUDGET_MS);
        const written = readLockHolder(path);
        expect(written?.pid).toBe(child.pid);
        // The holder read its own mark before it took the lock (the fixture
        // asks again while it does not answer): it is written.
        expect(written?.birth).not.toBeNull();
        expect(
          await untilAnswered('the holder, sync', () => birthMarkSync(child.pid!), unread, left()),
        ).toBe(written!.birth);
        expect(
          await untilAnswered('the holder, async', () => birthMark(child.pid!), unread, left()),
        ).toBe(written!.birth);
        // A take reads the holder's mark too: LOCK_UNCONFIRMED is that reading
        // not answering in time, asked again; LOCK_HELD is the verdict.
        const unconfirmed = (err: OwnedLockError): boolean => err.code === 'LOCK_UNCONFIRMED';
        const sync = await untilAnswered(
          'a sync take',
          () => refusal(Promise.resolve().then(() => takeOwnedLockSync(path, { purpose: 't' }))),
          unconfirmed,
          left(),
        );
        const async_ = await untilAnswered(
          'an async take',
          () => refusal(takeOwnedLock(path, { purpose: 't' })),
          unconfirmed,
          left(),
        );
        for (const err of [sync, async_]) {
          expect(err.code).toBe('LOCK_HELD');
          expect(err.message).toContain(`a real holder (pid ${child.pid}`);
        }
      } finally {
        // Outright, through the handle we hold (#841).
        child.kill('SIGKILL');
        await exited;
      }
      // This process writes the mark it keeps once read: read it first.
      const mine = await untilAnswered('this process', () => ownBirthMarkSync(), unread, left());
      const lock = takeOwnedLockSync(path, { purpose: 't' });
      expect(lock.tookOver?.pid).toBe(child.pid);
      expect(readLockHolder(path)).toMatchObject({ pid: process.pid, birth: mine });
      expect(
        await untilAnswered(
          'this process, read again',
          () => birthMarkSync(process.pid),
          unread,
          left(),
        ),
      ).toBe(mine);
      lock.release();
    },
    REAL_HOLDER_TIMEOUT_MS,
  );
});
