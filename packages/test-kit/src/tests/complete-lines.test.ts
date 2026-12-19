// Ce que lit un test pendant qu'un autre processus écrit (#1278) : les états
// réels du fichier, puis plusieurs écrivains à la fois.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  completeLines,
  jsonLines,
  parseJsonLines,
  parsePidLines,
  pidLines,
  readLines,
  untilLines,
} from '../complete-lines';
import { maxPidOf } from '../process-watch';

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
    // What Number() would take and a pid is not: 0 (a watch on "process 0"),
    // a sign, a fraction, an exponent, a space.
    for (const line of ['0', '-3', '1.5', '1e3', ' 12']) {
      const file = fileHolding(`${line}\n`);
      expect(() => pidLines(file)).toThrow(`${file}, line 1: not a pid: ${JSON.stringify(line)}`);
    }
  });

  it('a pid line holds a number this system can give a process: at most its bound, never beyond', () => {
    // 2147483647 outside Windows (what process.kill takes), 4294967295 on
    // Windows (a DWORD); both bounds are proven per platform in
    // process-watch-gate.test.ts.
    const max = maxPidOf();
    expect(max).toBe(process.platform === 'win32' ? 4_294_967_295 : 2_147_483_647);
    expect(pidLines(fileHolding(`${String(max)}\n`))).toEqual([max]);
    for (const line of [String(max + 1), '999999999999999999999']) {
      const file = fileHolding(`41\n${line}\n`);
      expect(() => pidLines(file)).toThrow(`${file}, line 2: not a pid: ${JSON.stringify(line)}`);
    }
  });

  it('a character whose first bytes only are written stays after the cut, counted in bytes', () => {
    // '€' is three bytes (e2 82 ac); the writer has written two of them.
    const file = join(dir, `f${String(n++)}.ndjson`);
    writeFileSync(
      file,
      Buffer.concat([Buffer.from('"é€"\n"€', 'utf8'), Buffer.from([0xe2, 0x82])]),
    );
    expect(readLines(file)).toEqual({ exists: true, lines: ['"é€"'], pendingBytes: 6 });
    expect(jsonLines(file)).toEqual(['é€']);
  });

  it('a file that cannot be read for another reason than being absent is an error, not "absent"', () => {
    // A directory: readFileSync answers EISDIR, on Windows as on POSIX.
    expect(() => readLines(dir)).toThrow(/EISDIR/);
    expect(() => jsonLines(dir)).toThrow(/EISDIR/);
  });

  it('every complete line, in order, the last one included once its line end is written', () => {
    expect(jsonLines(fileHolding('{"a":1}\n{"b":2}\n'))).toEqual([{ a: 1 }, { b: 2 }]);
    expect(pidLines(fileHolding('41\n42\n'))).toEqual([41, 42]);
  });
});

describe('a bounded wait on a file being written (#1278)', () => {
  it('resolves on the fact: the lines, once they are complete', async () => {
    const file = fileHolding(null);
    setTimeout(() => appendFileSync(file, '{"a":1}\n{"b":'), 50);
    setTimeout(() => appendFileSync(file, '2}\n'), 150);
    expect(await untilLines(file, parseJsonLines, 2, { what: 'lines', timeoutMs: 10_000 })).toEqual(
      [{ a: 1 }, { b: 2 }],
    );
  });

  it('at its bound, says what was read: the complete lines, and the line still being written', async () => {
    const file = fileHolding('{"a":1}\n{"b":');
    await expect(
      untilLines(file, parseJsonLines, 2, { what: 'requests received', timeoutMs: 200 }),
    ).rejects.toThrow(
      /^requests received: 1 of 2 after \d+ ms in .*; complete lines read: \["\{\\"a\\":1\}"\]; a line was being written \(5 bytes after the last line end\)$/,
    );
  });

  it('at its bound, its count and the lines it lists come from one reading, even while the file grows', async () => {
    const file = fileHolding('{"a":0}\n');
    // A writer that appends right after each reading: a second look at the
    // file, for the message, would list one line more than the count.
    const growing = (f: string, lines: string[]): unknown[] => {
      appendFileSync(f, '{"a":1}\n');
      return parseJsonLines(f, lines);
    };
    const err = await untilLines(file, growing, 1_000, { what: 'lines', timeoutMs: 100 }).then(
      () => new Error('resolved'),
      (e: Error) => e,
    );
    const said = /^lines: (\d+) of 1000 after \d+ ms in .*; complete lines read: (\[.*\]); /.exec(
      err.message,
    );
    expect(said, err.message).not.toBeNull();
    expect(JSON.parse(said![2]!)).toHaveLength(Number(said![1]));
  });

  it('measures its bound on a monotonic clock: the system time set forward during the wait does not end it', async () => {
    const file = fileHolding(null);
    setTimeout(() => appendFileSync(file, '{"a":1}\n'), 100);
    // The system clock jumps one hour forward right after the wait has begun.
    const realNow = Date.now.bind(Date);
    let calls = 0;
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => (calls++ === 0 ? realNow() : realNow() + 3_600_000));
    try {
      expect(
        await untilLines(file, parseJsonLines, 1, { what: 'lines', timeoutMs: 10_000 }),
      ).toEqual([{ a: 1 }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('at its bound, says when the file was never created', async () => {
    const file = fileHolding(null);
    await expect(
      untilLines(file, parsePidLines, 1, { what: 'containers started', timeoutMs: 100 }),
    ).rejects.toThrow(
      /^containers started: 0 of 1 after \d+ ms in .*; complete lines read: \[\]; the file was never created$/,
    );
  });
});

/**
 * Les écrivains lancés, chacun avec sa sortie attendue dès son lancement : un
 * seul propriétaire, qui les arrête par leur poignée sur tous les chemins.
 */
const writers: Array<{ child: ChildProcess; exited: Promise<[number | null]> }> = [];
afterEach(async () => {
  for (const { child, exited } of writers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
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
    const errors: string[] = [];
    for (let w = 0; w < WRITERS; w++) {
      // Hidden, never detached, no inherited output.
      const child = spawn(
        process.execPath,
        ['-e', WRITER, file, String(w), String(LINES), String(SIZE)],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      child.stderr.on('data', (d: Buffer) => errors.push(d.toString()));
      writers.push({ child, exited: once(child, 'exit') as Promise<[number | null]> });
    }
    const exits = writers.map((x) => x.exited);
    let done = false;
    void Promise.all(exits).then(() => (done = true));

    // Read as often as possible until every writer has exited: the readings
    // that fall in the middle of an append are the ones this proves.
    let readings = 0;
    let last = 0;
    while (!done) {
      const seen = jsonLines<{ w: number; i: number; pad: string }>(file);
      expect(seen.length).toBeGreaterThanOrEqual(last);
      last = seen.length;
      readings++;
      await new Promise((r) => setImmediate(r));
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
