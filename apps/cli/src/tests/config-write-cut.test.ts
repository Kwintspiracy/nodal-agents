// config-write-cut.test.ts — a writer of config.json killed outright between
// staging its new file and renaming it into place.
//
// Through the one writer (packages/shared/src/nodal-config-file.ts): the new
// file is staged under a name of its own and renamed over config.json. Killed
// before the rename, the writer leaves config.json exactly as it was — never
// half a file, never an empty one — and its lock behind. The next writer does
// not wait forever on that lock, nor take it over by itself: it stops on
// CONFIG_LOCK_HELD, which names the file and says its holder has ended.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NodalConfigFileError,
  configLockPath,
  updateNodalConfig,
} from '@nodal-agents/shared/nodal-config-file';

const root = mkdtempSync(join(tmpdir(), 'nodal-config-cut-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/config-writer.fixture.ts', import.meta.url));

describe('a config.json write cut by the death of its writer @cap:installer-et-demarrer/moteur', () => {
  it('leaves the old file whole; the next writer stops on the lock, naming it, its holder gone', async () => {
    const file = join(root, 'config.json');
    const before = JSON.stringify({ ports: { web: 3100 }, auth: { mode: 'local-auth' } });
    writeFileSync(file, before);

    const child = spawn(process.execPath, ['--import', 'tsx', fixture, file], {
      cwd: cliDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stderr.on('data', (b: Buffer) => (output += b.toString()));
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (b: Buffer) => {
          output += b.toString();
          if (/STAGED \d+/.test(output)) resolve();
        });
        void exited.then(() => reject(new Error(`the writer ended first: ${output}`)));
      });
    } finally {
      // Outright, through the handle we hold (#841): nothing of it runs after.
      child.kill('SIGKILL');
      await exited;
    }

    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(existsSync(configLockPath(file))).toBe(true);

    const err = await updateNodalConfig(file, (cur) => ({ ...cur, bind: 'lan' }), {
      waitMs: 300,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NodalConfigFileError);
    expect((err as NodalConfigFileError).code).toBe('CONFIG_LOCK_HELD');
    expect((err as Error).message).toContain(`pid ${child.pid}`);
    expect((err as Error).message).toContain(
      `That process is no longer running: delete ${configLockPath(file)}`,
    );
    expect(readFileSync(file, 'utf-8')).toBe(before);
  }, 60_000);
});
