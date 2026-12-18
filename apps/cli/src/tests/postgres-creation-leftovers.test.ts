// postgres-creation-leftovers.test.ts — ce que le démarrage retire à côté du
// dossier de la base : seulement ce que `createCluster` fabrique. Sans base de
// données : de vrais dossiers, de vrais liens, et ce qui reste après.

import { describe, it, expect, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeUnfinishedCreations } from '../lib/postgres.ts';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('removeUnfinishedCreations @cap:installer-et-demarrer/moteur', () => {
  it('removes the creating folders createCluster makes, and nothing else next to the data directory', () => {
    root = mkdtempSync(join(tmpdir(), 'pg-leftovers-'));
    const dataDir = join(root, 'pg-data');
    const put = (name: string) => {
      mkdirSync(join(root!, name));
      writeFileSync(join(root!, name, 'kept.txt'), name);
    };
    // What createCluster makes: `<data dir>.creating-` + 12 lowercase hex.
    put('pg-data.creating-0123456789ab');
    // Names that only start like it: somebody's folders.
    put('pg-data.creating-backup');
    put('pg-data.creating-0123456789zz');
    put('pg-data.creating-0123456789abc');
    put('pg-data.creating-0123456789ab.old');
    // A file with the exact name: not a folder createCluster made.
    writeFileSync(join(root, 'pg-data.creating-aaaaaaaaaaaa'), 'a file');
    // A link with the exact name, pointing at somebody's folder: not followed.
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere', 'precious.txt'), 'keep me');
    symlinkSync(
      join(root, 'elsewhere'),
      join(root, 'pg-data.creating-bbbbbbbbbbbb'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    removeUnfinishedCreations(dataDir);

    expect(readdirSync(root).sort()).toEqual(
      [
        'elsewhere',
        'pg-data.creating-0123456789zz',
        'pg-data.creating-0123456789ab.old',
        'pg-data.creating-0123456789abc',
        'pg-data.creating-aaaaaaaaaaaa',
        'pg-data.creating-backup',
        'pg-data.creating-bbbbbbbbbbbb',
      ].sort(),
    );
    expect(existsSync(join(root, 'pg-data.creating-backup', 'kept.txt'))).toBe(true);
    expect(existsSync(join(root, 'elsewhere', 'precious.txt'))).toBe(true);
    expect(existsSync(join(root, 'pg-data.creating-bbbbbbbbbbbb', 'precious.txt'))).toBe(true);
  });

  it('a data directory whose parent does not exist yet: nothing to remove', () => {
    root = mkdtempSync(join(tmpdir(), 'pg-leftovers-'));
    expect(() => removeUnfinishedCreations(join(root!, 'absent', 'pg-data'))).not.toThrow();
  });
});
