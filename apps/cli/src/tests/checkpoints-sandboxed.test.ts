// checkpoints-sandboxed.test.ts — `nodal-agents checkpoints restore` ne doit
// rien exécuter sur l'hôte de ce qu'une commande confinée a planté dans le
// workspace (#628, audit P1-2, décision A du 16/10). Mesuré le 16/10 : un
// sous-dépôt imbriqué fait exécuter sa config (`core.fsmonitor`) par la
// restauration (son instantané de sécurité, puis le `checkout`).
//
// Même méthode que packages/tools/src/tests/git-sandboxed.test.ts : le piège
// est posé par une commande confinée, la commande plantée écrit un marqueur
// hors de toute racine du conteneur, et un TÉMOIN (un git lancé en direct sur
// l'hôte, sans le lanceur de Nodal) prouve qu'il est armé. Sur l'hôte, le
// lanceur (@nodal-agents/shared/internal-git) ne l'exécute pas non plus.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSandbox,
  JobProcessScope,
  mxcBackend,
  nodalProgramsSandbox,
  withNodalPrograms,
  noWorkspaceSandbox,
} from '@nodal-agents/sandbox';
import {
  diffFile,
  restoreCheckpoint,
  snapshot,
  type CheckpointPrograms,
} from '@nodal-agents/checkpoints';
import { resolveGitBinary } from '@nodal-agents/shared/git-binary';
import { runCheckpointsRestore } from '../commands/checkpoints';

const fwd = (p: string): string => p.split('\\').join('/');

// La config vitest du CLI n'a pas le setupFile des racines de test-kit : les
// scripts et le Node du courtier iraient sous le dossier de Nodal du profil.
// Redirigés ici, avant le premier appel au bac à sable (sandboxHostDir est lu
// à l'usage), dans le profil de ce fichier, retiré avec lui (profile-guard.ts).
process.env['NODALAI_SANDBOX_DIR'] = mkdtempSync(join(homedir(), 'nodal-cpsb-sandbox-'));

const available =
  process.platform === 'win32' && (await nodalProgramsSandbox().status()).state === 'available';

const jobSandbox = createSandbox(mxcBackend(undefined, 'deny-all'), { log: () => {} });

let root = '';
let ws = '';
let store = '';
let marker = '';
let hook = '';
let git = '';
const savedStore = process.env['NODALAI_CHECKPOINTS_ROOT'];

async function confined(body: string, cwd: string = ws): Promise<void> {
  const script = join(root, `plant-${Math.random().toString(36).slice(2)}.cjs`);
  await writeFile(
    script,
    `const { execFileSync } = require('child_process');\n` +
      `const fs = require('fs');\n` +
      `const git = ${JSON.stringify(git)};\n` +
      `const hook = ${JSON.stringify(`node "${fwd(hook)}"`)};\n` +
      body,
  );
  const scope = new JobProcessScope('checkpoints-sandboxed-plant', jobSandbox);
  try {
    const env: Record<string, string | undefined> = {};
    for (const n of ['SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'LOCALAPPDATA', 'USERPROFILE']) {
      env[n] = process.env[n];
    }
    const c = await scope.container([ws], env);
    const p = await c.start({ target: { file: process.execPath, args: [script] }, cwd, env });
    let err = '';
    p.stderr?.on('data', (d: Buffer) => (err += String(d)));
    expect(await p.done, err).toEqual({ kind: 'exit', exitCode: 0 });
  } finally {
    await scope.close();
  }
}

function hostGit(cwd: string, ...args: string[]): void {
  execFileSync(git, args, { cwd, stdio: 'ignore' });
}

/** Un sous-dépôt piégé, une photo, puis la commande confinée change l'arbre. */
async function plantedAndSnapshotted(): Promise<string> {
  const sub = join(ws, 'sub');
  await mkdir(sub);
  await writeFile(join(ws, 'a.txt'), 'a\n');
  hostGit(sub, 'init', '-q');
  await writeFile(join(sub, 'f.txt'), 'f\n');
  hostGit(sub, 'add', 'f.txt');
  hostGit(sub, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  await confined(`execFileSync(git, ['config', 'core.fsmonitor', hook]);\n`, sub);
  const one = await withNodalPrograms((programs) => snapshot(store, ws, 'one', { programs }), {
    workspace: noWorkspaceSandbox,
  });
  await confined(
    `fs.writeFileSync('sub/f.txt', 'changed ' + Date.now());\n` +
      `fs.writeFileSync('a.txt', 'changed ' + Date.now());\n`,
  );
  return one!.sha;
}

beforeAll(async () => {
  git = (await resolveGitBinary()) ?? '';
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'nodal-cpsb-')));
  ws = join(root, 'ws');
  store = join(root, 'checkpoints');
  process.env['NODALAI_CHECKPOINTS_ROOT'] = store;
  await mkdir(ws, { recursive: true });
  marker = join(root, 'HOST-MARKER');
  hook = join(root, 'hook.cjs');
  await writeFile(hook, `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran');\n`);
});

afterEach(async () => {
  if (savedStore === undefined) delete process.env['NODALAI_CHECKPOINTS_ROOT'];
  else process.env['NODALAI_CHECKPOINTS_ROOT'] = savedStore;
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* un conteneur qui tarde à lâcher un fichier : laissé à l'OS */
  }
});

describe.runIf(available)(
  'checkpoints restore runs git in the sandbox: a planted sub-repository never runs on the host @cap:executer-une-commande/moteur (Windows, MXC available)',
  () => {
    it('TÉMOIN : un git lancé EN DIRECT sur l’hôte (sans le lanceur de Nodal) exécute le piège', async () => {
      await plantedAndSnapshotted();
      // Le git du sous-dépôt, appelé comme le fait celui du dossier parent.
      hostGit(join(ws, 'sub'), 'status', '--porcelain');
      expect(existsSync(marker), 'the trap is not armed: this test would prove nothing').toBe(true);
    }, 120_000);

    it('la même restauration, git sur l’hôte par le lanceur, ne lance rien et restaure', async () => {
      const sha = await plantedAndSnapshotted();
      await restoreCheckpoint(store, ws, sha);
      expect(await readFile(join(ws, 'a.txt'), 'utf8')).toBe('a' + String.fromCharCode(10));
      expect(existsSync(marker), 'the planted command ran on the HOST').toBe(false);
    }, 120_000);

    it('la commande du CLI restaure sans rien lancer sur l’hôte', async () => {
      const sha = await plantedAndSnapshotted();
      await runCheckpointsRestore(sha.slice(0, 8), ws);
      expect(existsSync(marker), 'the planted command ran on the HOST').toBe(false);
    }, 120_000);
  },
);

// ─── Un ANCIEN checkpoint, lu dans le bac à sable ────────────────────────────
//
// Un checkpoint pris avant l'épingle du magasin se lit sous son propre régime :
// son git ouvre une VUE (un GIT_DIR dans le jetable de l'opération, les objets
// du magasin lus par GIT_OBJECT_DIRECTORY et l'alternate). En produit, ce git
// tourne DANS le conteneur : la vue doit y être lisible et inscriptible avec
// les seules racines que l'opération donne déjà (le workspace et son jetable en
// écriture, le magasin en lecture).

const ATTRIBUTES =
  [
    '* text=auto',
    '*.crlf text eol=crlf',
    'u16.txt text eol=crlf working-tree-encoding=UTF-16LE',
    'id.txt ident -text',
  ].join('\n') + '\n';

const b = (s: string): Buffer => Buffer.from(s, 'latin1');

const ORIGINAL: Readonly<Record<string, Buffer>> = {
  'e.crlf': b('a1\r\nb1\r\n'),
  'auto.txt': b('x1\r\ny1\r\n'),
  'u16.txt': Buffer.from('hé1\r\n', 'utf16le'),
  'id.txt': b('rev 1 $Id$\n'),
};

/** Un git de l'hôte, sans configuration de l'utilisateur ni du système. */
function plainGit(args: string[], env: Record<string, string> = {}): string {
  return execFileSync(git, args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: 'nul',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Nodal checkpoints',
      GIT_AUTHOR_EMAIL: 'checkpoints@nodal.local',
      GIT_COMMITTER_NAME: 'Nodal checkpoints',
      GIT_COMMITTER_EMAIL: 'checkpoints@nodal.local',
      ...env,
    },
  }).trim();
}

/**
 * Le workspace photographié une fois (le magasin, sa ref), puis un ANCIEN
 * checkpoint pris comme le faisait la version d'avant : les vraies commandes,
 * aucune épingle, un index neuf, un commit `<label> — <at>` sans marque.
 */
async function oldCheckpoint(): Promise<string> {
  await writeFile(join(ws, '.gitattributes'), ATTRIBUTES);
  await writeFile(join(ws, 'seed.txt'), 'seed\n');
  await withNodalPrograms((programs) => snapshot(store, ws, 'first', { programs }), {
    workspace: noWorkspaceSandbox,
  });
  for (const [path, bytes] of Object.entries(ORIGINAL)) await writeFile(join(ws, path), bytes);
  const gitDir = join(store, 'store');
  const ref = plainGit(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/nodal']);
  await rm(join(gitDir, 'info', 'attributes'), { force: true });
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: ws, GIT_INDEX_FILE: join(root, 'old-index') };
  plainGit(['add', '-A'], env);
  const tree = plainGit(['write-tree'], env);
  const parent = plainGit(['rev-parse', ref], env);
  const sha = plainGit(
    ['commit-tree', tree, '-m', `old — ${new Date().toISOString()}`, '-p', parent],
    env,
  );
  plainGit(['update-ref', ref, sha], env);
  // C'est bien un ancien : le magasin garde l'octet converti.
  expect(plainGit(['--git-dir', gitDir, 'cat-file', '-p', `${sha}:e.crlf`])).toBe('a1\nb1');
  return sha;
}

/** Ce que l'ancienne restauration écrivait : les conversions de git sur le blob. */
function convertedRestore(sha: string): Record<string, Buffer> {
  const blob = plainGit(['--git-dir', join(store, 'store'), 'rev-parse', `${sha}:id.txt`]);
  return {
    'e.crlf': ORIGINAL['e.crlf']!,
    'auto.txt': ORIGINAL['auto.txt']!,
    'u16.txt': ORIGINAL['u16.txt']!,
    'id.txt': b(`rev 1 $Id: ${blob} $\n`),
  };
}

async function scramble(): Promise<void> {
  for (const path of Object.keys(ORIGINAL)) await writeFile(join(ws, path), 'changed\n');
}

interface Launch {
  readonly command: string;
  readonly gitDir: string | undefined;
  readonly writableRoots: readonly string[];
  readonly readableRoots: readonly string[];
}

/** Les programmes du conteneur, et ce que chaque git y a reçu. */
function recording(programs: CheckpointPrograms, seen: Launch[]): CheckpointPrograms {
  const note = (args: readonly string[], opts: Parameters<CheckpointPrograms['spawn']>[2]) =>
    seen.push({
      command: args.find((a) => !a.startsWith('-')) ?? '',
      gitDir: opts.env['GIT_DIR'],
      writableRoots: opts.writableRoots,
      readableRoots: opts.readableRoots,
    });
  return {
    execFile: (file, args, opts) => {
      note(args, opts);
      return programs.execFile(file, args, opts);
    },
    spawn: (file, args, opts) => {
      note(args, opts);
      return programs.spawn(file, args, opts);
    },
  };
}

/** Chaque git qui a lu l'arbre par la vue : la vue est dans son jetable, rien d'autre. */
function expectViewInsideScratch(seen: readonly Launch[], command: string): void {
  const viaView = seen.filter((l) => l.command === command && l.gitDir?.endsWith('view'));
  expect(viaView.length, `no ${command} went through the view`).toBeGreaterThan(0);
  for (const l of viaView) {
    const scratch = join(l.gitDir!, '..');
    expect(scratch.startsWith(join(store, 'scratch'))).toBe(true);
    expect(l.writableRoots).toEqual([ws, scratch]);
    expect(l.readableRoots).toEqual([store]);
  }
}

async function expectFiles(expected: Record<string, Buffer>): Promise<void> {
  for (const [path, bytes] of Object.entries(expected)) {
    expect.soft(await readFile(join(ws, path)), path).toEqual(bytes);
  }
}

describe.runIf(available)(
  'an OLD checkpoint read in the sandbox: the view works inside the operation roots @cap:executer-une-commande/moteur (Windows, MXC available)',
  () => {
    it('restoring it through the confined programs gives back what its restore gave', async () => {
      const sha = await oldCheckpoint();
      await scramble();
      const seen: Launch[] = [];
      await withNodalPrograms(
        (programs) => restoreCheckpoint(store, ws, sha, recording(programs, seen)),
        { workspace: noWorkspaceSandbox },
      );
      await expectFiles(convertedRestore(sha));
      expectViewInsideScratch(seen, 'checkout');
    }, 180_000);

    it('the CLI restores it in the sandbox the same way', async () => {
      const sha = await oldCheckpoint();
      await scramble();
      await runCheckpointsRestore(sha.slice(0, 8), ws);
      await expectFiles(convertedRestore(sha));
    }, 180_000);

    it('the diff of an unchanged file against it says unchanged; a real change says diff', async () => {
      const sha = await oldCheckpoint();
      const seen: Launch[] = [];
      for (const path of Object.keys(ORIGINAL)) {
        const diff = await withNodalPrograms(
          (programs) => diffFile(store, ws, sha, null, path, recording(programs, seen)),
          { workspace: noWorkspaceSandbox },
        );
        expect.soft(diff.kind, path).toBe('unchanged');
      }
      expectViewInsideScratch(seen, 'add');
      await writeFile(join(ws, 'e.crlf'), 'other\r\n');
      const changed = await withNodalPrograms(
        (programs) => diffFile(store, ws, sha, null, 'e.crlf', programs),
        { workspace: noWorkspaceSandbox },
      );
      expect(changed.kind).toBe('diff');
    }, 180_000);
  },
);
