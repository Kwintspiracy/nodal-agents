// owned-lock-own-mark.test.ts — a process reads its own birth mark ONCE.
//
// On Windows a reading is a PowerShell run (150 to 200 ms measured), on macOS a
// `ps` run. A short lock taken around every write of a state file must not pay
// it at every take. The child processes are counted here because the count IS
// the property; the marks written in the lock files are asserted too.
//
// Separate file: `node:child_process` is wrapped, and the platform is set to
// Windows, for the whole module.

import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runs: string[][] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      runs.push([file, ...args]);
      return '134420637718409760\r\n';
    },
    execFile: (
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void,
    ) => {
      runs.push([file, ...args]);
      setTimeout(() => cb(null, '134420637718409760\r\n'), 5);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
Object.defineProperty(process, 'platform', { value: 'win32' });
const { takeOwnedLock, takeOwnedLockSync, readLockHolder } = await import('../owned-lock');

const root = mkdtempSync(join(tmpdir(), 'nodal-owned-lock-mark-'));
afterAll(() => {
  Object.defineProperty(process, 'platform', platform);
  rmSync(root, { recursive: true, force: true });
});

const ownReadings = () => runs.filter((r) => r.some((a) => a.includes(`(${process.pid})`)));

describe('the own birth mark, read once per process @cap:installer-et-demarrer/moteur', () => {
  it('many takes, synchronous and not, concurrent or not: one reading of its own mark', async () => {
    const paths = Array.from({ length: 6 }, (_, i) => join(root, `${i}.lock`));
    const concurrent = await Promise.all(
      paths.slice(0, 3).map((p) => takeOwnedLock(p, { purpose: 't' })),
    );
    const later = [
      takeOwnedLockSync(paths[3]!, { purpose: 't' }),
      await takeOwnedLock(paths[4]!, { purpose: 't' }),
      takeOwnedLockSync(paths[5]!, { purpose: 't' }),
    ];
    for (const p of paths) expect(readLockHolder(p)?.birth).toBe('win32:134420637718409760');
    expect(ownReadings()).toHaveLength(1);
    for (const l of [...concurrent, ...later]) l.release();
  });
});
