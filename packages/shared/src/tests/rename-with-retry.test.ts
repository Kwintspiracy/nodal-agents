// rename-with-retry.test.ts — the one rename that survives another program's
// passing hold (Windows), and only that.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RENAME_RETRY_MS, renameWithRetry, retryTransientHold } from '../rename-with-retry';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nodal-rename-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const failWith = (code: string): Error => Object.assign(new Error(`${code}: test`), { code });

describe('renameWithRetry @cap:installer-et-demarrer/moteur', () => {
  it('a transient refusal is tried again until the rename goes through', () => {
    let tries = 0;
    const renamed: string[] = [];
    renameWithRetry('a', 'b', {
      retryTransient: true,
      rename: (from, to) => {
        tries++;
        if (tries < 4) throw failWith(['EPERM', 'EACCES', 'EBUSY'][tries - 1]!);
        renamed.push(`${from}->${to}`);
      },
    });
    expect(renamed).toEqual(['a->b']);
  });

  it('past the bound, the system’s own error comes out', () => {
    const started = Date.now();
    let err: unknown = null;
    try {
      renameWithRetry('a', 'b', {
        retryTransient: true,
        budgetMs: 150,
        rename: () => {
          throw failWith('EBUSY');
        },
      });
    } catch (e) {
      err = e;
    }
    expect((err as NodeJS.ErrnoException).code).toBe('EBUSY');
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it('any other error comes out at the first try, and so does a transient one where it is not retried', () => {
    for (const [code, retryTransient] of [
      ['ENOENT', true],
      ['EXDEV', true],
      ['EPERM', false],
    ] as const) {
      let tries = 0;
      let err: unknown = null;
      try {
        renameWithRetry('a', 'b', {
          retryTransient,
          rename: () => {
            tries++;
            throw failWith(code);
          },
        });
      } catch (e) {
        err = e;
      }
      expect((err as NodeJS.ErrnoException).code).toBe(code);
      expect(tries).toBe(1);
    }
  });

  it('renames a real file over another, which is replaced whole', () => {
    writeFileSync(join(dir, 'new'), 'new');
    writeFileSync(join(dir, 'target'), 'old');
    renameWithRetry(join(dir, 'new'), join(dir, 'target'));
    expect(readFileSync(join(dir, 'target'), 'utf-8')).toBe('new');
    expect(existsSync(join(dir, 'new'))).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: a target another process holds a moment is replaced once it lets go',
    async () => {
      writeFileSync(join(dir, 'new'), 'new');
      writeFileSync(join(dir, 'target'), 'old');
      const marker = join(dir, 'held');
      // Another process opens the target alone (share mode none) for 600 ms.
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const fs=require('fs');const fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|0x10000000);` +
            `fs.writeFileSync(process.argv[2],'');setTimeout(()=>fs.closeSync(fd),600);`,
          join(dir, 'target'),
          marker,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 20));
      renameWithRetry(join(dir, 'new'), join(dir, 'target'));
      await exited;
      expect(readFileSync(join(dir, 'target'), 'utf-8')).toBe('new');
      expect(RENAME_RETRY_MS).toBe(3_000);
    },
    20_000,
  );
});

// The policy itself, for any operation (the removal of a lock file is its
// second user): what the operation returns comes back, the same codes are
// tried again, the same bound holds.
describe('retryTransientHold @cap:installer-et-demarrer/moteur', () => {
  it('returns what the operation returns once a transient refusal has passed', () => {
    let tries = 0;
    const got = retryTransientHold(
      () => {
        if (++tries < 3) throw failWith('EBUSY');
        return 'read';
      },
      { retryTransient: true },
    );
    expect(got).toBe('read');
    expect(tries).toBe(3);
  });

  it('any other error at the first try, and past the bound the system’s own', () => {
    let tries = 0;
    expect(() =>
      retryTransientHold(
        () => {
          tries++;
          throw failWith('ENOENT');
        },
        { retryTransient: true },
      ),
    ).toThrow('ENOENT: test');
    expect(tries).toBe(1);
    expect(() =>
      retryTransientHold(
        () => {
          throw failWith('EACCES');
        },
        { retryTransient: true, budgetMs: 50 },
      ),
    ).toThrow('EACCES: test');
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: a file another process holds a moment is removed once it lets go',
    async () => {
      const file = join(dir, 'lock');
      writeFileSync(file, 'x');
      const marker = join(dir, 'held');
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const fs=require('fs');const fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|0x10000000);` +
            `fs.writeFileSync(process.argv[2],'');setTimeout(()=>fs.closeSync(fd),600);`,
          file,
          marker,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 20));
      expect(() => unlinkSync(file)).toThrow(/EPERM|EBUSY|EACCES/);
      retryTransientHold(() => unlinkSync(file));
      await exited;
      expect(existsSync(file)).toBe(false);
    },
    20_000,
  );
});
