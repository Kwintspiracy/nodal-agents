// exact-bytes.test.ts — a checkpoint holds the bytes that were on disk, and a
// restore writes those bytes back, whatever the workspace's `.gitattributes`.
//
// The store's git reads the agent's workspace as its work tree, so the
// workspace's attributes apply to it: `text`, `text=auto`, `eol`, the legacy
// `crlf`, `working-tree-encoding` and `ident` all convert content with no
// program at all. `* text=auto` is in a great many ordinary repositories. The
// store pins every one of them off for every path (`$GIT_DIR/info/attributes`,
// the highest-precedence attributes file there is); these tests prove it on a
// real store, through the package's public functions, on every OS.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  diffFile,
  freezeSnapshotIndex,
  releaseFrozenIndex,
  restoreCheckpoint,
  snapshot,
  statusAgainstFrozenIndex,
} from './checkpoints';

let root = '';
let ws = '';
let store = '';

/** A git with no user or system configuration, like Nodal's own. */
const isolated = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'nul' : '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
});

/** The bytes the store holds for `path` in commit `sha` (no conversion: a blob). */
function storedBytes(sha: string, path: string): Buffer {
  return execFileSync(
    'git',
    ['--git-dir', join(store, 'store'), 'cat-file', 'blob', `${sha}:${path}`],
    {
      env: isolated(),
    },
  );
}

const b = (s: string): Buffer => Buffer.from(s, 'latin1');

/**
 * The workspace: one file per attribute kind that converts content, plus a
 * binary, a `.gitattributes` in a subfolder and a macro. Each file's bytes are
 * ones its attribute would change on the way in or on the way out.
 */
const ATTRIBUTES =
  [
    '[attr]crlfy text eol=crlf',
    '* text=auto',
    '*.bat text eol=crlf',
    '*.sh text eol=lf',
    'legacy.txt crlf',
    'id.txt ident',
    'u16.txt working-tree-encoding=UTF-16LE',
    '*.m crlfy',
  ].join('\n') + '\n';

const FILES: Readonly<Record<string, Buffer>> = {
  // text=auto: stored with LF, written back with the platform's line ending.
  'crlf.txt': b('one\r\ntwo\r\n'),
  'lf.txt': b('one\ntwo\n'),
  'mixed.txt': b('a\r\nb\n'),
  // explicit eol=: written back CRLF / LF whatever the stored bytes.
  'w.bat': b('echo a\necho b\n'),
  's.sh': b('echo a\r\necho b\r\n'),
  // the legacy `crlf` attribute (= text).
  'legacy.txt': b('l1\r\nl2\r\n'),
  // ident: `$Id$` is expanded on checkout, collapsed on add.
  'id.txt': b('rev $Id$\n'),
  // working-tree-encoding: stored as UTF-8, written back as UTF-16LE.
  'u16.txt': Buffer.from('hé\r\n', 'utf16le'),
  // a macro that sets text and eol.
  'macro.m': b('m1\nm2\n'),
  // a binary with CR LF, a lone CR and NUL bytes inside.
  'bin.dat': Buffer.from([0x89, 0x50, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x0d, 0xff, 0x0a]),
  // a .gitattributes in a SUBFOLDER (below) forces eol=lf here.
  'sub/deep.txt': b('d1\r\nd2\r\n'),
};

function writeWorkspace(): void {
  mkdirSync(join(ws, 'sub'), { recursive: true });
  writeFileSync(join(ws, '.gitattributes'), ATTRIBUTES);
  writeFileSync(join(ws, 'sub', '.gitattributes'), '* text eol=lf\n');
  for (const [path, bytes] of Object.entries(FILES)) writeFileSync(join(ws, path), bytes);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nodal octets exacts '));
  ws = join(root, 'ws');
  store = join(root, 'checkpoints');
  writeWorkspace();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('checkpoints hold and restore exact bytes, whatever the workspace attributes say @cap:executer-une-commande/moteur', () => {
  it('the store holds the bytes on disk, and a restore writes them back, for every attribute kind', async () => {
    const one = await snapshot(store, ws, 'one');
    expect(one).not.toBeNull();

    for (const [path, bytes] of Object.entries(FILES)) {
      expect.soft(storedBytes(one!.sha, path), `stored bytes of ${path}`).toEqual(bytes);
    }

    for (const path of Object.keys(FILES)) writeFileSync(join(ws, path), 'changed\n');
    await restoreCheckpoint(store, ws, one!.sha);

    for (const [path, bytes] of Object.entries(FILES)) {
      expect.soft(readFileSync(join(ws, path)), `restored bytes of ${path}`).toEqual(bytes);
    }
  }, 120_000);

  it('a file whose bytes do not match its declared encoding is snapshotted like any other', async () => {
    // A BOM under `working-tree-encoding=UTF-16LE`: git refuses to convert it,
    // and a converting `add` fails the whole snapshot.
    const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi\n', 'utf16le')]);
    writeFileSync(join(ws, 'u16.txt'), bom);
    const one = await snapshot(store, ws, 'one');
    expect(one).not.toBeNull();
    expect(storedBytes(one!.sha, 'u16.txt')).toEqual(bom);
  }, 120_000);

  it('a change of line endings only is a change, for the diff, the next snapshot and the frozen status', async () => {
    const one = await snapshot(store, ws, 'one');
    expect(one).not.toBeNull();
    const frozen = await freezeSnapshotIndex(store, ws);
    expect(frozen.kind).toBe('frozen');

    // Same text, other line endings: CRLF → LF, LF → CRLF, the same size with
    // the endings swapped, and under eol= in the subfolder.
    writeFileSync(join(ws, 'crlf.txt'), 'one\ntwo\n');
    writeFileSync(join(ws, 'lf.txt'), 'one\r\ntwo\r\n');
    writeFileSync(join(ws, 'mixed.txt'), 'a\nb\r\n');
    writeFileSync(join(ws, 'sub', 'deep.txt'), 'd1\nd2\n');

    // The write audit: the status against the frozen index of the snapshot.
    if (frozen.kind === 'frozen') {
      const status = await statusAgainstFrozenIndex(store, ws, frozen.indexFile);
      await releaseFrozenIndex(frozen.indexFile);
      expect(status.kind).toBe('status');
      if (status.kind === 'status') {
        const modified = status.stdout
          .split('\0')
          .filter((e) => e.length > 3 && e[1] === 'M')
          .map((e) => e.slice(3))
          .sort();
        expect.soft(modified).toEqual(['crlf.txt', 'lf.txt', 'mixed.txt', 'sub/deep.txt']);
      }
    }

    // The dashboard's diff against the working tree.
    for (const path of ['crlf.txt', 'lf.txt', 'mixed.txt', 'sub/deep.txt']) {
      expect
        .soft((await diffFile(store, ws, one!.sha, null, path)).kind, `diff of ${path}`)
        .toBe('diff');
    }

    // The next snapshot records it, and the diff between the two shows it.
    const two = await snapshot(store, ws, 'two');
    expect(two).not.toBeNull();
    expect(storedBytes(two!.sha, 'crlf.txt')).toEqual(b('one\ntwo\n'));
    const between = await diffFile(store, ws, one!.sha, two!.sha, 'lf.txt');
    expect(between.kind).toBe('diff');
    if (between.kind === 'diff') expect(between.text).toContain('+one\r');
  }, 120_000);

  it('a store made before the pin is repaired: its indexes, hashed under the workspace attributes, are not reused', async () => {
    const one = await snapshot(store, ws, 'one');
    expect(one).not.toBeNull();

    // What a store of an earlier version looks like: no pin, and an index
    // hashed WITH the workspace's conversions (by a plain git), whose stats
    // match the files on disk.
    rmSync(join(store, 'store', 'info', 'attributes'), { force: true });
    const indexes = readdirSync(join(store, 'indexes')).filter((n) => /^[0-9a-f]{16}$/.test(n));
    expect(indexes).toHaveLength(1);
    const index = join(store, 'indexes', indexes[0]!);
    rmSync(index);
    const past = new Date(Date.now() - 60_000);
    for (const path of Object.keys(FILES)) utimesSync(join(ws, path), past, past);
    for (const name of ['.gitattributes', 'sub/.gitattributes'])
      utimesSync(join(ws, name), past, past);
    execFileSync('git', ['add', '-A'], {
      cwd: ws,
      env: {
        ...isolated(),
        GIT_DIR: join(store, 'store'),
        GIT_WORK_TREE: ws,
        GIT_INDEX_FILE: index,
      },
      stdio: 'ignore',
    });
    expect(existsSync(index)).toBe(true);

    // Nothing changed on disk: the next snapshot still stores the exact bytes.
    writeFileSync(join(ws, 'new.txt'), 'new\n');
    const two = await snapshot(store, ws, 'two');
    expect(two).not.toBeNull();
    for (const [path, bytes] of Object.entries(FILES)) {
      expect.soft(storedBytes(two!.sha, path), `stored bytes of ${path}`).toEqual(bytes);
    }
  }, 120_000);
});
