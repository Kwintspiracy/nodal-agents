// start-lock-clock.test.ts — setting the clock never hands a live start's lock
// to another start.
//
// Review of #1251, pass 2: on Linux the holder's identity was a start time
// derived from the wall clock minus the time since boot. The clock moved by
// more than two seconds (NTP, an administrator), and the same live holder
// seemed born at another moment: the next `up` declared it gone, removed its
// lock and started alongside it.
//
// Run on every platform against the Linux code path: this process is made to
// report `linux`, and the two kernel files the mark is read from are served
// from memory for this process's pid (everything else is the real file
// system). The wall clock is then moved by an hour between the two starts.
// The real-system reading of the mark is proven by
// packages/shared/src/tests/owned-lock.test.ts.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROC: Record<string, string> = {
  [`/proc/${process.pid}/stat`]:
    `${process.pid} (node) S 1 1 1 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 4567890 1000 100 ` +
    '18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0',
  '/proc/uptime': '86400.00 172800.00\n',
  '/proc/sys/kernel/random/boot_id': '0b1e2c3d-4e5f-6071-8293-a4b5c6d7e8f9\n',
};

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) =>
    typeof path === 'string' && path in PROC
      ? PROC[path]
      : (actual.readFileSync as (...a: unknown[]) => unknown)(
          path,
          ...rest,
        )) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

// Not about the folder: the start lock names it and makes it private first,
// and both read the folder's path for the platform this process reports,
// which is `linux` here whatever the machine (a Windows temp path is not a
// Linux one). They are answered with the folder as given; the step itself is
// proven in start-lock.test.ts and packages/shared/src/tests/nodal-instances.test.ts.
vi.mock('@nodal-agents/shared/nodal-home', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nodal-agents/shared/nodal-home')>()),
  nodalHome: (env: Readonly<Record<string, string | undefined>>) => env['NODALAI_HOME']!,
}));
vi.mock('@nodal-agents/shared/nodal-instances', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nodal-agents/shared/nodal-instances')>()),
  makeNodalHomePrivate: (env: Readonly<Record<string, string | undefined>>) => ({
    dir: env['NODALAI_HOME']!,
    madePrivate: [],
    readableBy: [],
  }),
}));

const { StartLockError, acquireStartLock } = await import('../lib/start-lock.ts');

const root = mkdtempSync(join(tmpdir(), 'nodal-start-lock-clock-'));
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', platform);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the start lock across a clock change @cap:installer-et-demarrer/moteur', () => {
  for (const shift of [3_600_000, -3_600_000, 5_000]) {
    it(`a live holder stays the holder when the clock moves by ${shift / 1000} s`, async () => {
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 18, 10, 0, 0) });
      const dir = mkdtempSync(join(root, 'lock-'));
      const first = await acquireStartLock('up', { env: { NODALAI_HOME: dir } });
      try {
        vi.setSystemTime(Date.now() + shift);
        const second = await acquireStartLock('up', { env: { NODALAI_HOME: dir } }).then(
          (lock) => {
            lock.release();
            return null;
          },
          (err: unknown) => err,
        );
        expect(second).toBeInstanceOf(StartLockError);
        expect((second as InstanceType<typeof StartLockError>).code).toBe('START_LOCK_HELD');
        expect((second as Error).message).toContain(`pid ${process.pid}`);
      } finally {
        first.release();
      }
    });
  }
});
