// start-sites.test.ts — tout départ du paquet a un propriétaire (#1265) : les
// deux règles de start-sites.ts, sur le paquet, et leur comportement général
// prouvé sur des sources données en chaînes.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatViolations, listSourceFiles } from '@nodal-agents/test-kit';
import { startSites, type Site } from './start-sites';

const srcDir = join(fileURLToPath(import.meta.url), '..', '..');

/** Le vocabulaire, déclaré comme dans le paquet, plus la source à juger. */
const VOCABULARY = [
  "import { spawn } from 'node:child_process';",
  'export class MxcBroker { start() { spawn(a); } }',
  'export function startNodalProxy(x: { a: 1 }) { server.listen(0); }',
  'export function openJobObjectContainer() { spawn(h); }',
  "export function killProcessTree() { spawn('taskkill'); }",
  'export class JobProcessScope { go() { spawn(c); return openJobObjectContainer(); } }',
].join('\n');

const unheld = (source: string): string[] =>
  startSites([
    { file: 'vocabulary.ts', source: VOCABULARY },
    { file: 'judged.ts', source },
  ])
    .filter((s) => s.heldBy === null)
    .map((s) => `${s.file}:${s.line} ${s.rule} ${s.what}`);

const SPAWNS = "import { spawn as run } from 'node:child_process';\n";

describe('every start of the sandbox package has an owner (#1265) @cap:executer-une-commande/moteur', () => {
  it('the package: no primitive outside a named start or the job, no named start outside own( or the job', () => {
    const sites = listSourceFiles(srcDir, { skipDirs: ['tests'] }).map((file) => ({
      file: relative(srcDir, file).replace(/\\/g, '/'),
      source: readFileSync(file, 'utf-8'),
    }));
    const found = startSites(sites);
    const violations = found
      .filter((s: Site) => s.heldBy === null)
      .map((s) => ({ file: s.file, line: s.line, rule: s.rule, text: s.what }));
    expect(
      violations,
      formatViolations('start without an owner: declare it and say who holds it', violations),
    ).toEqual([]);
    // The rule reads something: the package does start things.
    expect(found.filter((s) => s.rule === 'primitive').length).toBeGreaterThan(0);
  });

  it('a spawn outside any named start is red; the same inside one is not', () => {
    expect(unheld(`${SPAWNS}export function helper() { run('x'); }`)).toEqual([
      'judged.ts:2 primitive run(',
    ]);
    expect(unheld(`${SPAWNS}export function f() { http.createServer().listen(0); }`)).toEqual([
      'judged.ts:2 primitive .listen(',
    ]);
  });

  it('child_process reached other than by a named import is red: the rule could not see its spawns', () => {
    const source = [
      "import type { ChildProcess } from 'node:child_process';",
      "import * as cp from 'node:child_process';",
      "const { fork } = require('child_process');",
      "const later = await import('node:child_process');",
      "const script = `const { spawn } = require('child_process');`;",
    ].join('\n');
    expect(unheld(source)).toEqual([
      'judged.ts:2 primitive child_process reached other than by a named import',
      'judged.ts:3 primitive child_process reached other than by a named import',
      'judged.ts:4 primitive child_process reached other than by a named import',
    ]);
  });

  it('a named start called outside own( is red; inside own( or the job it is held', () => {
    expect(unheld('const b = new MxcBroker(a);')).toEqual([
      'judged.ts:1 named start new MxcBroker(',
    ]);
    expect(
      unheld("owner.own('the broker', Promise.resolve().then(() => new MxcBroker(a)), c, o);"),
    ).toEqual([]);
    expect(unheld('const p = startNodalProxy([], { signal });')).toEqual([
      'judged.ts:1 named start startNodalProxy(',
    ]);
  });

  it('in a string, a template or a comment, nothing is a start', () => {
    const source = [
      SPAWNS,
      '// run(x) and new MxcBroker(a) in a comment',
      'const script = `const c = run(m.file, ${JSON.stringify({ a: 1 })}); s.listen(0);`;',
      "const s = 'startNodalProxy(x)'; const re = /run\\(/;",
    ].join('\n');
    expect(unheld(source)).toEqual([]);
  });

  it('a vocabulary name without its declaration is red: the rule would keep nothing', () => {
    expect(
      startSites([{ file: 'judged.ts', source: 'new MxcBroker(a);' }])
        .filter((s) => s.rule === 'declaration')
        .map((s) => s.what),
    ).toEqual([
      'MxcBroker',
      'startNodalProxy',
      'openJobObjectContainer',
      'killProcessTree',
      'JobProcessScope',
    ]);
  });
});
