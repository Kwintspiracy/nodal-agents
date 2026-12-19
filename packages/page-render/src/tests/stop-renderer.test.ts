// stop-renderer.test.ts — l'arrêt d'un navigateur de rendu tue son ARBRE, pas
// seulement sa racine (#1255), sur de vrais processus et sans navigateur.
//
// L'arbre : une racine `node`, lancée comme puppeteer lance le navigateur
// (cheffe de son groupe sous Unix, `detached` sous Unix seulement), qui lance
// un enfant, qui lance un petit-enfant. Les deux descendants tournent sans
// fin (dans la limite de 60 s, pour qu'un test qui échoue ne laisse rien de
// durable) et ne regardent pas leur parent, comme le processus de rendu d'une
// page bloquée dans `for (;;) {}`. Sous Windows ils sont lancés `detached`
// (DETACHED_PROCESS : aucune console) : un enfant non détaché d'un `node`
// meurt avec le job Node de son parent, ce que les enfants du navigateur ne
// font pas (même forme que job-owns-processes.test.ts dans packages/sandbox).
//
// Ce qui se prouve : quand `stopRenderer` rend la main, la racine et chaque
// descendant sont morts, et il le dit (`false`).
//
// Mutation vérifiée (annulée ensuite) : l'ancien ordre remis dans
// `stopRenderer` (demander à la racine de sortir, comme `browser.close()`,
// attendre sa sortie, ne tuer l'arbre que si elle vit encore) : la racine
// sort, rien n'est tué, l'enfant et le petit-enfant vivent : rouge.
//
// Nettoyage : chaque descendant est tenu par une veille (`watchProcess`) et
// tué par elle, jamais par son numéro (#841) ; la racine par son handle.

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import { stopRenderer } from '../render';

// Un maillon de l'arbre : écrit son pid, lance le maillon suivant s'il en
// reste, puis tourne. La racine sort quand on le lui demande (une ligne sur
// son entrée), comme un navigateur à qui l'on dit `close()`.
const LINK = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [dir, name, below] = process.argv.slice(2);
if (below) {
  const [next, ...rest] = below.split(',');
  spawn(process.execPath, [__filename, dir, next, rest.join(',')], {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform === 'win32',
  });
}
writeFileSync(join(dir, name + '.pid'), String(process.pid));
if (name === 'root') process.stdin.on('data', () => process.exit(0));
setTimeout(() => process.exit(0), 60_000);
setInterval(() => {}, 1_000);
`;

let dir = '';
let root: ChildProcess | null = null;
const watches: ProcessWatch[] = [];

afterEach(() => {
  for (const w of watches.splice(0)) {
    w.kill('SIGKILL');
    w.release();
  }
  if (root !== null && root.exitCode === null && root.signalCode === null) root.kill('SIGKILL');
  root = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

async function pidOf(name: string): Promise<number> {
  const file = join(dir, `${name}.pid`);
  for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
  expect(existsSync(file), `${name} never wrote its pid`).toBe(true);
  return Number(readFileSync(file, 'utf-8'));
}

async function deadWithin(w: ProcessWatch, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (w.alive()) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

describe('stopRenderer: the whole tree of a renderer is gone when it returns (#1255) @cap:travailler-sur-des-fichiers/moteur', () => {
  it('kills the root and every descendant that does not watch its parent', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nodal-stop-renderer-'));
    const link = join(dir, 'link.cjs');
    writeFileSync(link, LINK);
    root = spawn(process.execPath, [link, dir, 'root', 'child,grandchild'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const rootPid = await pidOf('root');
    expect(rootPid).toBe(root.pid);
    for (const name of ['child', 'grandchild']) {
      const w = await watchProcess(await pidOf(name));
      watches.push(w);
      expect(w.alive(), `${name} should be running before the stop`).toBe(true);
    }

    const began = Date.now();
    const survived = await stopRenderer(rootPid, root);
    const tookMs = Date.now() - began;

    expect(survived, `stopRenderer said the root survived (${tookMs} ms)`).toBe(false);
    // Unix : tué par SIGKILL, un descendant reste un instant un zombie avant
    // que son nouveau parent le ramasse ; d'où une courte attente.
    const [child, grandchild] = watches;
    expect(await deadWithin(child!, 2_000), `the child outlived the stop (${tookMs} ms)`).toBe(
      true,
    );
    expect(
      await deadWithin(grandchild!, 2_000),
      `the grandchild outlived the stop (${tookMs} ms)`,
    ).toBe(true);
  }, 30_000);
});
