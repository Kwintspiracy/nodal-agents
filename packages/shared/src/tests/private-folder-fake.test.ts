// private-folder-fake.test.ts — the one fake of the permission module
// (packages/test-kit/src/private-folder-fake.ts) replaces the WHOLE module:
// every function the module exports is faked, kept because it touches nothing
// outside the process, or throws when called. A fake that replaced one
// function while the product called another let the real tool run under a
// test of `up` (#1217); here, a function added to the module and put in
// neither list turns every test that uses the fake red.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as real from '../private-folder';
import {
  FAKED,
  KEPT,
  privateFolderAnswering,
  type PrivacyAnswer,
} from '@nodal-agents/test-kit/private-folder-fake';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-fake-'));
  vi.mocked(execFileSync).mockClear();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the permission fake replaces the whole module @cap:installer-et-demarrer/moteur', () => {
  it('names every function the module exports, once, as faked or kept, and nothing else', () => {
    const exported = Object.entries(real)
      .filter(([, v]) => typeof v === 'function')
      .map(([k]) => k)
      .sort();
    const classified = [...FAKED, ...KEPT].sort();
    expect(classified).toEqual([...new Set(classified)]);
    expect(classified).toEqual(exported);
  });

  it('a function the module exports and the fake does not name throws, naming itself', () => {
    const grown = { ...real, setSomethingNew: (): number => 1 };
    const fake = privateFolderAnswering(grown, { refusal: null });
    expect(() => fake.setSomethingNew()).toThrow(
      /private-folder-fake: setSomethingNew is exported by the permission module and is not faked/,
    );
    // What is kept is the real thing.
    expect(fake.entryLets).toBe(real.entryLets);
    expect(fake.PrivateFolderError).toBe(real.PrivateFolderError);
  });

  it('private: the folders to change are created, the one only checked is not, and no tool runs', () => {
    const fake = privateFolderAnswering(real, { refusal: null });
    const a = join(root, 'a');
    const b = join(root, 'b');
    const checked = join(root, 'checked');
    expect(
      fake.makeFoldersPrivate([{ dir: a }, { dir: b }, { dir: checked, folder: 'check' }]),
    ).toEqual({ changes: [], readers: [] });
    expect([existsSync(a), existsSync(b), existsSync(checked)]).toEqual([true, true, false]);
    expect(fake.makeFolderPrivate(join(root, 'c'))).toEqual({ changes: [], readers: [] });
    expect(fake.assertPrivateFolder(a)).toEqual([]);
    fake.protectNewSecretFile(join(a, 'config.json.1.tmp'));
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
  });

  it('refused: every faked function refuses with the code asked, naming the folder', () => {
    const answer: PrivacyAnswer = {
      refusal: 'its owner is another account',
      code: 'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
    };
    const fake = privateFolderAnswering(real, answer);
    const a = join(root, 'a');
    const refusals = [
      () => fake.makeFoldersPrivate([{ dir: a }, { dir: join(root, 'b') }]),
      () => fake.makeFolderPrivate(a),
      () => fake.assertPrivateFolder(a),
      () => fake.protectNewSecretFile(join(a, 'secrets.key.tmp')),
    ];
    for (const refuse of refusals) {
      let err: unknown = null;
      try {
        refuse();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(real.PrivateFolderError);
      expect(err).toMatchObject({
        code: 'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
        folder: a,
        reason: 'its owner is another account',
      });
    }
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
  });
});
