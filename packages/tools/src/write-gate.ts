// write-gate.ts — a tool writes to disk only if the seam judged its targets
// before anyone was asked (#1252, Codex review pass 1).
//
// `executeTool` refuses a call whose write targets fail to resolve BEFORE the
// approval gate (`resolveWriteTargets`, step 1.5): the owner is never asked to
// approve a write that cannot run. That holds only for a tool that DECLARES
// its targets. This gate makes the declaration impossible to forget: while
// `executeTool` runs a tool, every guarded write (`builtin/file-ops/guarded-fs.ts`,
// the only disk writes of this package, held by `architecture.test.ts`) asks
// here first, and a tool without `resolveWriteTargets` is stopped at its first
// write, loudly (invariant #4). It cannot ship working without the declaration.
//
// Outside `executeTool` (a tool's `execute` called directly, in a unit test)
// there is no approval to come before, and nothing is asked here.

import { AsyncLocalStorage } from 'node:async_hooks';

interface RunningTool {
  readonly name: string;
  readonly declaresWriteTargets: boolean;
}

const running = new AsyncLocalStorage<RunningTool>();

/** Raised by a guarded write of a tool that declares no write targets: a platform bug. */
export class UndeclaredWriteError extends Error {
  constructor(tool: string) {
    super(
      `write_targets_undeclared: the tool "${tool}" writes to disk but declares no ` +
        '`resolveWriteTargets`, so its targets were not judged before approval. Nothing was ' +
        'written. This is a bug in the tool, not in the call.',
    );
    this.name = 'UndeclaredWriteError';
  }
}

/** Runs `execute` as the tool `tool`: its guarded writes ask `assertWriteDeclared`. */
export function runAsTool<T>(
  tool: { readonly name: string; readonly resolveWriteTargets?: unknown },
  execute: () => Promise<T>,
): Promise<T> {
  return running.run(
    { name: tool.name, declaresWriteTargets: typeof tool.resolveWriteTargets === 'function' },
    execute,
  );
}

/** Throws `UndeclaredWriteError` when the running tool declares no write targets. */
export function assertWriteDeclared(): void {
  const tool = running.getStore();
  if (tool !== undefined && !tool.declaresWriteTargets) throw new UndeclaredWriteError(tool.name);
}
