// interrupted-permission-write.ts — a write of permissions that stops after the
// folder, doubled at its boundary: the system tool (`execFileSync`, Windows) or
// `chmodSync` (POSIX). The product's code is left as it ships; the test file
// replaces those two functions by pass-through spies (`vi.mock`) and hands them
// here.
//
// Windows: the reading before and the reading after are the real tool. The call
// that sets the permissions (the one that names the folder to set) is the real
// tool too, but:
//   - `fail`: run with the list of files emptied, so the folder really is set
//     and its files are not, then stopped as a failed tool stops (an error with
//     its stderr);
//   - `skip`: run with the list of files emptied, and its answer returned: the
//     reading after finds the files as they were;
//   - `hang`: run with a 1 ms bound, so the real tool really is cut and Node
//     answers ETIMEDOUT, as it does past the product's own bound. The cut may
//     come before the script sets anything (the bound covers the start of
//     PowerShell too): what it proves is what the call that sets the
//     permissions gives when it does not answer within its bound, not a write
//     cut halfway. A write stopped after the folder is set is proven by `fail`
//     and `skip` only.
// POSIX: the folder's chmod is the real one; the first chmod of a file inside
// it throws (`fail`) or does nothing (`skip`). POSIX runs no tool: no `hang`.

import type { execFileSync } from 'node:child_process';
import type { chmodSync } from 'node:fs';
import type { Mock } from 'vitest';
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
  const folder = resolve(dir);
  const realExec = doubles.execFileSync.getMockImplementation();
  if (realExec === undefined) throw new Error('execFileSync is not a pass-through spy');
  doubles.execFileSync.mockImplementation(((
    file: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; timeout?: number },
  ) => {
    if (options?.env?.['NODAL_PRIVATE_FOLDER'] !== folder) {
      return realExec(file, args, options as never);
    }
    if (how === 'hang') return realExec(file, args, { ...options, timeout: 1 } as never);
    const answer = realExec(file, args, {
      ...options,
      env: { ...options.env, NODAL_PRIVATE_RESET: '' },
    } as never);
    if (how === 'skip') return answer;
    throw Object.assign(new Error(`Command failed: ${file}`), {
      status: 1,
      stderr: 'Exception calling "SetAccessControl": stopped by the test after the folder',
    });
  }) as ExecFileSyncFn);

  const chmod = doubles.chmodSync;
  const realChmod = chmod?.getMockImplementation();
  if (chmod !== null && realChmod !== undefined) {
    chmod.mockImplementation((path, mode) => {
      const target = resolve(String(path));
      if (target === folder || dirname(target) !== folder) {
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
