// interrupted-permission-write.ts — a write of permissions that stops after the
// folder, doubled at its boundary: the system tool (`execFileSync`, Windows) or
// `chmodSync` (POSIX). The product's code is left as it ships; the test file
// replaces those two functions by pass-through spies (`vi.mock`) and hands them
// here.
//
// Windows: the readings (before and after) are the real PowerShell. The write
// is icacls.exe: the folder's calls (`/grant:r`, then `/inheritance:r`, run on
// the folder as resolved), then each secret file's (`/grant:r` and
// `/inheritance:r`, then `/remove:g` for each account an entry set on it lets
// in). The folder's
// calls are the real tool, but:
//   - `fail`: the first call on a file of the folder is not run, and stops as
//     a failed tool stops (an error with its stderr): the folder really is set
//     and its files are not;
//   - `skip`: every call on a file of the folder is not run, and answers as if
//     it had been: the reading after finds the files as they were;
//   - `hang`: each call on the folder runs with a 1 ms bound, so the real tool
//     really is cut and Node answers ETIMEDOUT, as it does past the product's
//     own bound. The cut may come before the tool sets anything: what it
//     proves is what a call that sets the permissions gives when it does not
//     answer within its bound, not a write cut halfway. A write stopped after
//     the folder is set is proven by `fail` and `skip` only.
// POSIX: the folder's chmod is the real one; the first chmod of a file inside
// it throws (`fail`) or does nothing (`skip`). POSIX runs no tool: no `hang`.

import type { execFileSync } from 'node:child_process';
import type { chmodSync } from 'node:fs';
import type { Mock } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type PermissionWriteInterruption = 'fail' | 'skip' | 'hang';

type ExecFileSyncFn = typeof execFileSync;
type ChmodSyncFn = typeof chmodSync;

/**
 * Interrupt the writes of permissions on `dir` until the returned function is
 * called, which puts back the pass-through.
 */
export function interruptPermissionWrite(
  how: PermissionWriteInterruption,
  dir: string,
  doubles: {
    readonly execFileSync: Mock<ExecFileSyncFn>;
    readonly chmodSync: Mock<ChmodSyncFn> | null;
  },
): () => void {
  // The folder as named, and as the product resolves it before any call.
  const named = resolve(dir);
  const real = existsSync(named) ? realpathSync(named) : named;
  const isTheFolder = (p: string): boolean => p === named || p === real;
  const realExec = doubles.execFileSync.getMockImplementation();
  if (realExec === undefined) throw new Error('execFileSync is not a pass-through spy');
  doubles.execFileSync.mockImplementation(((
    file: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; timeout?: number },
  ) => {
    const isIcacls = /(^|[\\/])icacls\.exe$/i.test(file);
    const target = resolve(args[0] ?? '');
    const setsFolder =
      isIcacls && (args[1] === '/grant:r' || args[1] === '/inheritance:r') && isTheFolder(target);
    const setsAFile =
      isIcacls &&
      ['/grant:r', '/inheritance:r', '/remove:g'].includes(args[1] ?? '') &&
      !isTheFolder(target) &&
      isTheFolder(dirname(target));
    if (setsFolder) {
      return realExec(file, args, (how === 'hang' ? { ...options, timeout: 1 } : options) as never);
    }
    if (!setsAFile || how === 'hang') return realExec(file, args, options as never);
    if (how === 'skip') return `processed file: ${target}\r\nSuccessfully processed 1 files`;
    throw Object.assign(new Error(`Command failed: ${file}`), {
      status: 5,
      stderr: `${target}: stopped by the test after the folder`,
    });
  }) as ExecFileSyncFn);

  const chmod = doubles.chmodSync;
  const realChmod = chmod?.getMockImplementation();
  if (chmod !== null && realChmod !== undefined) {
    chmod.mockImplementation((path, mode) => {
      const target = resolve(String(path));
      if (isTheFolder(target) || !isTheFolder(dirname(target))) {
        realChmod(path, mode);
        return;
      }
      if (how === 'fail') {
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${path}'`), {
          code: 'EPERM',
        });
      }
    });
  }

  return () => {
    doubles.execFileSync.mockImplementation(realExec);
    if (chmod !== null && realChmod !== undefined) chmod.mockImplementation(realChmod);
  };
}
