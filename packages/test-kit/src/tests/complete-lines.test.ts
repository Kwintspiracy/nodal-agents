// Ce que lit un test pendant qu'un autre processus écrit (#1278) : les états
// réels du fichier, puis plusieurs écrivains à la fois.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeLines, jsonLines, pidLines } from '../complete-lines';

const dir = mkdtempSync(join(tmpdir(), 'nodal-complete-lines-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let n = 0;
/** Un fichier dans l'état donné, tel qu'un écrivain l'a laissé à cet instant. */
function fileHolding(content: string | null): string {
  const file = join(dir, `f${String(n++)}.ndjson`);
  if (content !== null) writeFileSync(file, content);
  return file;
}

describe('a file of lines read while another process writes it (#1278)', () => {
  it('a file not created yet holds no line', () => {
    const file = fileHolding(null);
    expect(completeLines(file)).toEqual([]);
    expect(jsonLines(file)).toEqual([]);
    expect(pidLines(file)).toEqual([]);
  });

  it('a file created but still empty holds no line (the state of the three red CI runs)', () => {
    const file = fileHolding('');
    expect(completeLines(file)).toEqual([]);
    expect(jsonLines(file)).toEqual([]);
    expect(pidLines(file)).toEqual([]);
  });

  it('a last line with no line end yet is left for the next reading', () => {
    expect(jsonLines(fileHolding('{"a":1}\n{"b":'))).toEqual([{ a: 1 }]);
    expect(jsonLines(fileHolding('{"a":1}\n{"b":2}'))).toEqual([{ a: 1 }]);
    // The pid being written is not a shorter pid: `1234\n` read after `123`.
    expect(pidLines(fileHolding('41\n123'))).toEqual([41]);
  });

  it('a first line still being written leaves the file with no line', () => {
    expect(jsonLines(fileHolding('{"a"'))).toEqual([]);
    expect(pidLines(fileHolding('12'))).toEqual([]);
  });

  it('a complete line that does not read is an error, said with its number and content', () => {
    const json = fileHolding('{"a":1}\nnot json\n{"b":2}\n');
    expect(() => jsonLines(json)).toThrow(`${json}, line 2: not JSON`);
    expect(() => jsonLines(json)).toThrow('"not json"');
    const pids = fileHolding('41\nx1\n42\n');
    expect(() => pidLines(pids)).toThrow(`${pids}, line 2: not a pid: "x1"`);
  });

  it('every complete line, in order, the last one included once its line end is written', () => {
    expect(jsonLines(fileHolding('{"a":1}\n{"b":2}\n'))).toEqual([{ a: 1 }, { b: 2 }]);
    expect(pidLines(fileHolding('41\n42\n'))).toEqual([41, 42]);
  });
});

/**
 * Un écrivain : `node -e <script> <fichier> <numéro> <lignes> <taille>`. Chaque
 * ligne part en UNE écriture en mode ajout, comme celles du faux SDK MXC.
 */
const WRITER = `
const fs = require('fs');
const [file, w, count, size] = process.argv.slice(1);
for (let i = 0; i < Number(count); i++) {
  fs.appendFileSync(file, JSON.stringify({ w: Number(w), i, pad: 'x'.repeat(Number(size)) }) + '\\n');
}
`;

describe('several processes appending to the same file while it is read (#1278)', () => {
  it('no line is ever cut by another writer, and every reading in between holds only whole lines', async () => {
    const file = fileHolding(null);
    const WRITERS = 4;
    const LINES = 150;
    const SIZE = 4_000;
    const writers = Array.from({ length: WRITERS }, (_, w) =>
      spawn(process.execPath, ['-e', WRITER, file, String(w), String(LINES), String(SIZE)], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      }),
    );
    const errors: string[] = [];
    for (const c of writers) c.stderr.on('data', (d: Buffer) => errors.push(d.toString()));
    const exits = writers.map(async (c) => (await once(c, 'exit')) as [number | null]);
    let done = false;
    void Promise.all(exits).then(() => (done = true));

    // Read as often as possible until every writer has exited: the readings
    // that fall in the middle of an append are the ones this proves.
    let readings = 0;
    let last = 0;
    try {
      while (!done) {
        const seen = jsonLines<{ w: number; i: number; pad: string }>(file);
        expect(seen.length).toBeGreaterThanOrEqual(last);
        last = seen.length;
        readings++;
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      // A reading that failed leaves writers running: stopped through their handle.
      for (const c of writers) if (c.exitCode === null && c.signalCode === null) c.kill();
      await Promise.all(exits);
    }

    expect(errors.join('')).toBe('');
    for (const [code] of await Promise.all(exits)) expect(code).toBe(0);
    const all = jsonLines<{ w: number; i: number; pad: string }>(file);
    expect(all).toHaveLength(WRITERS * LINES);
    for (const line of all) expect(line.pad).toHaveLength(SIZE);
    // Each writer's lines arrive whole and in its own order.
    for (let w = 0; w < WRITERS; w++) {
      expect(all.filter((l) => l.w === w).map((l) => l.i)).toEqual(
        Array.from({ length: LINES }, (_, i) => i),
      );
    }
    expect(readings).toBeGreaterThan(1);
  }, 120_000);
});
