// read-counter-while-written.test.ts — une valeur unique (un pid, un port)
// qu'un AUTRE processus écrit avec `writeFileSync`, qui crée le fichier PUIS
// l'écrit (#1278). Trois tests la lisaient dès que le fichier existait, et
// pouvaient la lire vide : `Number('')` vaut 0, et `watchProcess(0)` suivait.
// Ils passent par `readCounter`, qui relit, borné, jusqu'à un entier.
//
// Mutations vérifiées (chacune annulée ensuite) :
//   - `readCounter` qui rend `Number(text)` sans exiger un entier → « a file
//     that stays empty » rouge (il rend 0) ;
//   - la lecture d'avant (`Number(readFileSync(f, 'utf8'))`) à la place de
//     `readCounter` → « a value written after its file was created » rouge (0) ;
//   - le message d'un fichier vide redevenu `content ""` → « a file that stays
//     empty » rouge.

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCounter } from '../counter-process';
import { waitForFile } from '../wait-for-file';

const dir = mkdtempSync(join(tmpdir(), 'nodal-read-counter-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/**
 * Les écrivains lancés, chacun avec sa sortie attendue dès son lancement : un
 * seul propriétaire, qui les arrête par leur poignée sur tous les chemins.
 */
const writers: Array<{ child: ChildProcess; exited: Promise<unknown> }> = [];
function hiddenWriter(script: string, file: string): void {
  const child = spawn(process.execPath, ['-e', script, file], {
    stdio: 'ignore',
    windowsHide: true,
  });
  writers.push({ child, exited: once(child, 'exit') });
}
afterEach(async () => {
  for (const { child, exited } of writers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

describe('a single value another process writes, read through readCounter (#1278)', () => {
  it('a file that stays empty is "nothing written", never the number 0', () => {
    const file = join(dir, 'empty.pid');
    writeFileSync(file, '');
    expect(() => readCounter(file)).toThrow(
      `no number in ${file} (nothing written: the file is empty)`,
    );
  });

  it('a value written after its file was created is read once written, not as 0', async () => {
    const file = join(dir, 'late.pid');
    // The writer's worst instant, made certain: the file exists, empty, for 300 ms.
    hiddenWriter(
      "const fs = require('fs'); fs.writeFileSync(process.argv[1], ''); setTimeout(() => fs.writeFileSync(process.argv[1], '4242'), 300);",
      file,
    );
    await waitForFile(file, { timeoutMs: 10_000 });
    expect(readCounter(file)).toBe(4242);
  });
});
