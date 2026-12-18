// state-files-race.test.ts — creating a state file (`config.json`, `secrets.key`)
// goes through the one exclusive creation of the repo (exclusive-create.ts):
// a staging name replaced between the write and `link()` is never reported as
// a success, and leaves nothing at the target.
//
// Separate file: `linkSync` is wrapped to play the adversary EXACTLY between
// the write and the link, which no other case must undergo.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hook = vi.hoisted(() => ({
  beforeLink: undefined as undefined | ((staged: string) => void),
}));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    linkSync: (existing: string, target: string): void => {
      hook.beforeLink?.(existing);
      real.linkSync(existing, target);
    },
  };
});

const { createStateFile, StateFileError } = await import('../state-files');

const SPEC = {
  label: 'a test file',
  parse: (text: string): string => text,
  kind: 'single-copy' as const,
  // What is tested here is the exclusive creation; the private folder has its own tests.
  carriesSecret: false,
  recovery: 'Put it back.',
};

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nodal-state-race-'));
});
afterEach(() => {
  hook.beforeLink = undefined;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('createStateFile — the staging name is replaced before link() @cap:installer-et-demarrer/moteur', () => {
  it('never reports success for a file that is not the one it wrote, and leaves nothing at the target', () => {
    const adversary = join(dir, 'adversary.txt');
    writeFileSync(adversary, 'WRITTEN BY SOMEONE ELSE');
    let replaced = false;
    hook.beforeLink = (staged) => {
      try {
        renameSync(adversary, staged);
        replaced = true;
      } catch {
        // The staged file held open may forbid replacing it (Windows): the
        // attack does not happen, and the branch below checks the other case.
      }
    };
    const target = join(dir, 'secrets.key');

    let error: unknown;
    try {
      createStateFile(target, 'WRITTEN BY NODAL', SPEC);
    } catch (e) {
      error = e;
    }

    if (replaced) {
      expect(error).toBeInstanceOf(StateFileError);
      expect(readdirSync(dir)).toEqual([]);
    } else {
      expect(error).toBeUndefined();
      expect(readFileSync(target, 'utf8')).toBe('WRITTEN BY NODAL');
      expect(readdirSync(dir).sort()).toEqual(['adversary.txt', 'secrets.key']);
    }
  });
});
