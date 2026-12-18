// checkpoint-regime.test.ts — a checkpoint taken before the store pinned its
// attributes keeps the meaning it had: restoring it gives back the bytes its
// restore gave, and the working tree is compared to it under the same rules.
// A new checkpoint stays exact. The store's pin is never lifted for the old
// ones, even while another workspace is being photographed.
//
// An OLD checkpoint is built here the way the earlier version built it: real
// git commands, the workspace as work tree, the workspace's shared index, NO
// pin in the store, a commit whose message is `<label> — <at>` and nothing
// else. Nothing of the expected result is written in advance.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostProgramRunner, type ProgramRunner } from '@nodal-agents/shared/internal-git';
import { diffFile, ensureStore, restoreCheckpoint, snapshot, workspaceKey } from './checkpoints';
import { isCheckpointError } from './failure';

let root = '';
let store = '';

const PIN = '* -text -eol -crlf -working-tree-encoding -ident -filter\n';
const pinFile = (): string => join(store, 'store', 'info', 'attributes');

/** A plain git, with no user or system configuration (like Nodal's own). */
function rawGit(args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'nul' : '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Nodal checkpoints',
      GIT_AUTHOR_EMAIL: 'checkpoints@nodal.local',
      GIT_COMMITTER_NAME: 'Nodal checkpoints',
      GIT_COMMITTER_EMAIL: 'checkpoints@nodal.local',
      ...env,
    },
  }).trim();
}

const storeGit = (args: string[]): string => rawGit(['--git-dir', join(store, 'store'), ...args]);

/** The bytes the store holds for `path` in `sha` (a blob: no conversion). */
const storedBytes = (sha: string, path: string): Buffer =>
  execFileSync('git', ['--git-dir', join(store, 'store'), 'cat-file', 'blob', `${sha}:${path}`], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });

/** A checkpoint as the earlier version took it: no pin, no mark. */
function oldSnapshot(ws: string, label: string): string {
  rmSync(pinFile(), { force: true });
  const key = workspaceKey(ws);
  const ref = `refs/nodal/${key}`;
  const env = {
    GIT_DIR: join(store, 'store'),
    GIT_WORK_TREE: ws,
    GIT_INDEX_FILE: join(store, 'indexes', key),
  };
  rawGit(['add', '-A'], env);
  const tree = rawGit(['write-tree'], env);
  let parent = '';
  try {
    parent = rawGit(['rev-parse', '--verify', '--quiet', ref], env);
  } catch {
    /* the first checkpoint of this workspace */
  }
  const args = ['commit-tree', tree, '-m', `${label} — ${new Date().toISOString()}`];
  if (parent) args.push('-p', parent);
  const sha = rawGit(args, env);
  rawGit(['update-ref', ref, sha], env);
  return sha;
}

const b = (s: string): Buffer => Buffer.from(s, 'latin1');
const native = (s: string): string => (process.platform === 'win32' ? s : s.replace(/\r\n/g, '\n'));

const ATTRIBUTES =
  [
    '* text=auto',
    '*.crlf text eol=crlf',
    'u16.txt text eol=crlf working-tree-encoding=UTF-16LE',
    'id.txt ident -text',
  ].join('\n') + '\n';

type State = Readonly<Record<string, Buffer>>;

/** One state of the workspace; `n` makes each state's bytes its own. */
function state(n: number): State {
  return {
    // CRLF under `text eol=crlf`.
    'e.crlf': b(`a${n}\r\nb${n}\r\n`),
    // CRLF under `* text=auto`.
    'auto.txt': b(`x${n}\r\ny${n}\r\n`),
    // UTF-16LE under `working-tree-encoding`.
    'u16.txt': Buffer.from(`hé${n}\r\n`, 'utf16le'),
    // `$Id$` under `ident`.
    'id.txt': b(`rev ${n} $Id$\n`),
  };
}

function writeState(ws: string, s: State): void {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, '.gitattributes'), ATTRIBUTES);
  for (const [path, bytes] of Object.entries(s)) writeFileSync(join(ws, path), bytes);
}

function scramble(ws: string, s: State): void {
  for (const path of Object.keys(s)) writeFileSync(join(ws, path), 'changed\n');
}

/**
 * What the earlier restore wrote for an old checkpoint of state `s`: git's
 * documented conversions of the stored blob, per the attributes above.
 */
function convertedRestore(sha: string, s: State): State {
  const blob = storeGit(['rev-parse', `${sha}:id.txt`]);
  return {
    'e.crlf': s['e.crlf']!,
    'auto.txt': b(native(s['auto.txt']!.toString('latin1'))),
    'u16.txt': s['u16.txt']!,
    'id.txt': b(s['id.txt']!.toString('latin1').replace('$Id$', `$Id: ${blob} $`)),
  };
}

function expectFiles(ws: string, expected: State, what: string): void {
  for (const [path, bytes] of Object.entries(expected)) {
    expect.soft(readFileSync(join(ws, path)), `${what}: ${path}`).toEqual(bytes);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nodal régime checkpoints '));
  store = join(root, 'checkpoints');
  await ensureStore(store);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('a checkpoint is read under its own regime @cap:executer-une-commande/moteur', () => {
  it('the fixture is an old checkpoint: the store holds converted bytes', () => {
    const ws = join(root, 'ws');
    writeState(ws, state(1));
    const old = oldSnapshot(ws, 'old');
    expect(storedBytes(old, 'e.crlf')).toEqual(b('a1\nb1\n'));
    expect(storedBytes(old, 'u16.txt')).toEqual(Buffer.from('hé1\n', 'utf8'));
    expect(storeGit(['log', '-1', '--format=%B', old])).not.toContain('Nodal-Checkpoint-Bytes');
  });

  it('restoring an old checkpoint gives back what its restore gave; the pin stays', async () => {
    const ws = join(root, 'ws');
    const one = state(1);
    writeState(ws, one);
    const old = oldSnapshot(ws, 'old');
    scramble(ws, one);

    await restoreCheckpoint(store, ws, old);

    expectFiles(ws, convertedRestore(old, one), 'old checkpoint restored');
    expect(readFileSync(pinFile(), 'utf8')).toBe(PIN);
  }, 120_000);

  it('a chain of old then new checkpoints: each one restored under its own regime', async () => {
    const ws = join(root, 'ws');
    const states = [state(1), state(2), state(3), state(4)];
    writeState(ws, states[0]!);
    const o1 = oldSnapshot(ws, 'o1');
    writeState(ws, states[1]!);
    const o2 = oldSnapshot(ws, 'o2');
    writeState(ws, states[2]!);
    const n1 = (await snapshot(store, ws, 'n1'))!.sha;
    writeState(ws, states[3]!);
    const n2 = (await snapshot(store, ws, 'n2'))!.sha;
    // The new ones carry the mark; the subject is still `<label> — <at>`.
    expect(storeGit(['log', '-1', '--format=%s', n1])).toMatch(/^n1 — /);
    expect(storeGit(['log', '-1', '--format=%B', n1])).toContain('Nodal-Checkpoint-Bytes: exact');

    // Out of order, each from a scrambled tree.
    const plan: Array<[string, State]> = [
      [n1, states[2]!],
      [o1, convertedRestore(o1, states[0]!)],
      [n2, states[3]!],
      [o2, convertedRestore(o2, states[1]!)],
      [n1, states[2]!],
    ];
    for (const [sha, expected] of plan) {
      scramble(ws, states[0]!);
      const { safety } = await restoreCheckpoint(store, ws, sha);
      expectFiles(ws, expected, `restore of ${sha.slice(0, 8)}`);
      // The safety snapshot taken before a restore is a new one.
      if (safety) {
        expect(storeGit(['log', '-1', '--format=%B', safety.sha])).toContain(
          'Nodal-Checkpoint-Bytes: exact',
        );
      }
    }
  }, 240_000);

  it("the working tree is compared to an old checkpoint under that checkpoint's rules", async () => {
    const ws = join(root, 'ws');
    const one = state(1);
    writeState(ws, one);
    const old = oldSnapshot(ws, 'old');

    // Nothing changed since the old checkpoint.
    for (const path of Object.keys(one)) {
      expect
        .soft((await diffFile(store, ws, old, null, path)).kind, `unchanged ${path}`)
        .toBe('unchanged');
    }
    // A real change is still a change.
    writeFileSync(join(ws, 'e.crlf'), 'other\r\n');
    expect((await diffFile(store, ws, old, null, 'e.crlf')).kind).toBe('diff');

    // Against a new checkpoint, the comparison is exact: line endings count.
    const now = (await snapshot(store, ws, 'new'))!.sha;
    expect((await diffFile(store, ws, now, null, 'auto.txt')).kind).toBe('unchanged');
    writeFileSync(join(ws, 'auto.txt'), 'x1\ny1\n');
    expect((await diffFile(store, ws, now, null, 'auto.txt')).kind).toBe('diff');
  }, 120_000);

  it('restoring an old checkpoint while another workspace is photographed: the pin never moves', async () => {
    const wsOld = join(root, 'ws-old');
    const wsNew = join(root, 'ws-new');
    const one = state(1);
    writeState(wsOld, one);
    const old = oldSnapshot(wsOld, 'old');
    writeState(wsNew, state(5));
    await snapshot(store, wsNew, 'first'); // the pin is back
    scramble(wsOld, one);
    const later = state(6);
    writeState(wsNew, later);

    // What the store says while each git of either operation runs.
    const seen: string[] = [];
    const watching: ProgramRunner = {
      async execFile(file, args, opts) {
        seen.push(readFileSync(pinFile(), 'utf8'));
        return hostProgramRunner.execFile(file, args, opts);
      },
      spawn: (file, args, opts) => hostProgramRunner.spawn(file, args, opts),
    };
    const [, taken] = await Promise.all([
      restoreCheckpoint(store, wsOld, old, watching),
      snapshot(store, wsNew, 'meanwhile', { programs: watching }),
    ]);

    expectFiles(wsOld, convertedRestore(old, one), 'old checkpoint restored');
    expect(taken).not.toBeNull();
    for (const [path, bytes] of Object.entries(later)) {
      expect.soft(storedBytes(taken!.sha, path), `stored ${path}`).toEqual(bytes);
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([PIN]));
  }, 120_000);
});

describe('the regime is read strictly: an unread mark is an error, never an old checkpoint @cap:executer-une-commande/moteur', () => {
  /** A commit of the store over `tree`, with exactly this message. */
  function commitWith(tree: string, ...paragraphs: string[]): string {
    return storeGit(['commit-tree', tree, ...paragraphs.flatMap((p) => ['-m', p])]);
  }

  async function expectRefused(ws: string, sha: string, read: string): Promise<void> {
    const pattern = new RegExp(
      `CHECKPOINT_REGIME_UNREADABLE: checkpoint ${sha} carries Nodal-Checkpoint-Bytes ` +
        JSON.stringify(read).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    );
    // The restore says it as itself, and writes nothing.
    scramble(ws, state(1));
    await expect(restoreCheckpoint(store, ws, sha)).rejects.toThrow(pattern);
    expect(readFileSync(join(ws, 'e.crlf'), 'utf8')).toBe('changed\n');
    // The diff against the tree: a typed read failure carrying the same words,
    // never `unchanged` nor `not_in_snapshot`.
    const failed = await diffFile(store, ws, sha, null, 'e.crlf').then(
      (answer) => answer,
      (err: unknown) => err,
    );
    expect(isCheckpointError(failed), `diffFile answered ${JSON.stringify(failed)}`).toBe(true);
    expect((failed as Error).message).toMatch(pattern);
  }

  it('a mark of another value, or a doubled one, is refused loudly by restore and by the diff', async () => {
    const ws = join(root, 'ws');
    writeState(ws, state(1));
    const tree = storeGit(['rev-parse', `${(await snapshot(store, ws, 'seed'))!.sha}^{tree}`]);

    await expectRefused(
      ws,
      commitWith(tree, 'future — at', 'Nodal-Checkpoint-Bytes: exact-v2'),
      'exact-v2',
    );
    await expectRefused(
      ws,
      commitWith(
        tree,
        'doubled — at',
        'Nodal-Checkpoint-Bytes: exact\nNodal-Checkpoint-Bytes: exact',
      ),
      'exact\nexact',
    );
  }, 120_000);

  it('an old checkpoint whose label ends with the mark is never read as exact', async () => {
    const ws = join(root, 'ws');
    writeState(ws, state(1));
    // The earlier version wrote `${label} — ${at}`: the date follows the label.
    const old = oldSnapshot(ws, 'before tool\n\nNodal-Checkpoint-Bytes: exact');
    const read = storeGit([
      'log',
      '-1',
      '--format=%(trailers:key=Nodal-Checkpoint-Bytes,valueonly)',
      old,
    ]);
    expect(read).toMatch(/^exact — \d{4}-/);
    await expectRefused(ws, old, read);
  }, 120_000);

  it("a new checkpoint's regime does not depend on its label", async () => {
    const ws = join(root, 'ws');
    const one = state(1);
    writeState(ws, one);
    // Paragraphs, trailer-shaped lines, a divider: the mark stays the last
    // paragraph, the only one git reads trailers from.
    const label =
      'before tool\n\nNodal-Checkpoint-Bytes: converted\n---\nSigned-off-by: someone\n\nKey: value';
    const taken = (await snapshot(store, ws, label))!.sha;
    expect(
      storeGit(['log', '-1', '--format=%(trailers:key=Nodal-Checkpoint-Bytes,valueonly)', taken]),
    ).toBe('exact');
    scramble(ws, one);
    await restoreCheckpoint(store, ws, taken);
    expectFiles(ws, one, 'new checkpoint with a many-line label');
  }, 120_000);
});
