// place-then-judge.test.ts — une écriture partagée se juge sur ce qui est en
// place après. Sur de vrais fichiers : l'écriture échoue pour de vrai (un
// renommage dont la source n'existe plus), et l'état relu est celui du disque.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placeThenJudge } from '../place-then-judge';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** Pose `content` dans `file` par fichier de travail + renommage ; `between` passe entre les deux. */
function placeVia(file: string, content: string, between: () => void = () => {}) {
  return () => {
    const staged = `${file}.tmp`;
    writeFileSync(staged, content);
    between();
    renameSync(staged, file);
  };
}

const holds = (file: string, content: string) => () => {
  try {
    return readFileSync(file, 'utf8') === content;
  } catch {
    return false;
  }
};

describe('placeThenJudge @cap:installer-et-demarrer/moteur', () => {
  it('a placement that succeeds is this process’s own', () => {
    root = mkdtempSync(join(tmpdir(), 'place-judge-'));
    const file = join(root, 'f');
    expect(placeThenJudge(placeVia(file, 'right'), holds(file, 'right'))).toBe('placed');
    expect(readFileSync(file, 'utf8')).toBe('right');
  });

  it('a failed placement with the right state in place, put there by another hand, is found, not failed', () => {
    root = mkdtempSync(join(tmpdir(), 'place-judge-'));
    const file = join(root, 'f');
    // L'autre main pose le bon contenu, et retire le fichier de travail de
    // celle-ci : son renommage échoue pour de vrai (ENOENT).
    const other = () => {
      writeFileSync(file, 'right');
      rmSync(`${file}.tmp`);
    };
    expect(placeThenJudge(placeVia(file, 'right', other), holds(file, 'right'))).toBe('found');
  });

  it('a failed placement with a wrong state in place rethrows the placement’s own error, unchanged', () => {
    root = mkdtempSync(join(tmpdir(), 'place-judge-'));
    const file = join(root, 'f');
    const other = () => {
      writeFileSync(file, 'old');
      rmSync(`${file}.tmp`);
    };
    let caught: unknown;
    try {
      placeThenJudge(placeVia(file, 'right', other), holds(file, 'right'));
    } catch (e) {
      caught = e;
    }
    expect((caught as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect((caught as Error).message).toContain('rename');
    expect(readFileSync(file, 'utf8')).toBe('old');
  });

  it('a failed placement with nothing in place rethrows too', () => {
    root = mkdtempSync(join(tmpdir(), 'place-judge-'));
    const file = join(root, 'f');
    const refused = new Error('EACCES: permission denied');
    expect(() =>
      placeThenJudge(
        () => {
          throw refused;
        },
        holds(file, 'right'),
      ),
    ).toThrow(refused);
  });
});
