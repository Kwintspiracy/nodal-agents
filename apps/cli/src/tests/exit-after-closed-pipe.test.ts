// A process whose stdout and stderr readers are gone ends as `up`'s shutdown
// ends (a report line on stderr, a line on stdout, `exitAfterWrites(0)`) and
// exits 0: what the streams answer never turns into an uncaught error. The
// child is started hidden, on pipes the test holds, and stopped through its
// handle if it outlives the bound.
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
    const bound = setTimeout(() => child.kill(), 30_000);
    try {
      // Once it is ready, what it wrote at start is behind it.
      await new Promise<void>((resolve) => {
        let seen = '';
        child.stdout.on('data', (b: Buffer) => {
          seen += b.toString();
          if (seen.includes('READY')) resolve();
        });
      });
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.write('go\n');
      expect(await exited).toEqual({ code: 0, signal: null });
    } finally {
      clearTimeout(bound);
    }
  }, 40_000);
});
