// A process whose stdout and stderr readers are gone ends as `up`'s shutdown
// ends (a line on stdout, a wait, a report line on stderr, a last line,
// `exitAfterWrites(0)`) and exits 0: what the streams answer never turns into
// an uncaught error. The child is started hidden, on pipes the test holds.
// Its two output pipes are closed, and closed for good, before it is told to
// end. A child that exits before it is ready fails the case at once, with
// what it wrote; one still alive after 30 s is stopped through its handle,
// and the case waits for its exit before failing.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(HERE, '..', '..');

describe('exitAfterWrites, readers gone', () => {
  it('exits with the code asked when nothing reads its stdout and stderr any more', async () => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(HERE, 'fixtures', 'exit-after-closed-pipe.fixture.ts')],
      { cwd: CLI_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    let bounded = false;
    const bound = setTimeout(() => {
      bounded = true;
      child.kill();
    }, 30_000);
    let written = '';
    child.stdout.on('data', (b: Buffer) => (written += b.toString()));
    child.stderr.on('data', (b: Buffer) => (written += b.toString()));
    try {
      // Ready (what it wrote at start is behind it), or ended before that.
      const ready = await Promise.race([
        new Promise<true>((resolve) => {
          const check = (): void => {
            if (written.includes('READY')) resolve(true);
          };
          child.stdout.on('data', check);
          check();
        }),
        exited.then(() => false as const),
      ]);
      expect(ready, `the child ended before it was ready; it wrote:\n${written}`).toBe(true);
      const closed = (s: NodeJS.ReadableStream & { destroy(): void }) =>
        new Promise<void>((resolve) => {
          s.once('close', () => resolve());
          s.destroy();
        });
      await Promise.all([closed(child.stdout), closed(child.stderr)]);
      child.stdin.write('go\n');
      const end = await exited;
      expect(bounded, 'the child outlived the 30 s bound and was stopped').toBe(false);
      expect(end).toEqual({ code: 0, signal: null });
    } finally {
      clearTimeout(bound);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited;
      }
    }
  }, 40_000);
});
