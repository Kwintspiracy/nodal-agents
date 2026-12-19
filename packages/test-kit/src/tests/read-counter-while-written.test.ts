// read-counter-while-written.test.ts — une valeur unique (un pid, un port, le
// pid et le port d'un serveur en JSON) qu'un AUTRE processus écrit avec
// `writeFileSync`, qui crée le fichier PUIS l'écrit (#1278). Des tests la
// lisaient dès que le fichier existait, et pouvaient la lire vide :
// `Number('')` vaut 0, et `watchProcess(0)` suivait ; `JSON.parse('')` levait
// « Unexpected end of JSON input ». Ils passent par `readWritten`, sous sa forme
// entière (`readCounter`) ou objet (`readJsonObject`), qui relit, borné.
//
// Mutations vérifiées (chacune annulée ensuite) :
//   - `readCounter` qui rend `Number(text)` sans exiger un entier → « a file
//     that stays empty » rouge (il rend 0) ;
//   - la lecture d'avant (`Number(readFileSync(f, 'utf8'))`) à la place de
//     `readCounter` → « a value written after its file was created » rouge (0) ;
//   - le message d'un fichier vide redevenu `content ""` → « a file that stays
//     empty » rouge ;
//   - `integerOf` sans `Number.isSafeInteger` → « an integer beyond » rouge ;
//   - `readJsonObject` qui lit une seule fois (`JSON.parse` du fichier, la
//     lecture d'avant de sandbox-engine.test.ts:495) → « an object written
//     after » rouge (Unexpected end of JSON input) ;
//   - `objectOf` qui prend toute valeur JSON → « what reads as JSON but is not
//     an object » rouge ;
//   - le message sans le fichier (`no JSON object (…)`) → « a JSON object cut
//     short » rouge.

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCounter, readJsonObject } from '../counter-process';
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

  it('an integer beyond what a Number holds exactly is never read as another number', () => {
    // Number('9007199254740993') is 9007199254740992: a value nobody wrote.
    const file = join(dir, 'huge.pid');
    writeFileSync(file, '9007199254740993');
    expect(() => readCounter(file)).toThrow(`no number in ${file} (content "9007199254740993")`);
    writeFileSync(file, '9007199254740991');
    expect(readCounter(file)).toBe(9_007_199_254_740_991);
  });
});

describe('a JSON object another process writes, read through readJsonObject (#1278)', () => {
  it('an object written after its file was created is read once written, never as a syntax error', async () => {
    const file = join(dir, 'late.json');
    // The writer's worst instant, made certain: the file exists, empty, for 300 ms.
    hiddenWriter(
      "const fs = require('fs'); fs.writeFileSync(process.argv[1], ''); setTimeout(() => fs.writeFileSync(process.argv[1], JSON.stringify({ pid: 4242, port: 8080 })), 300);",
      file,
    );
    await waitForFile(file, { timeoutMs: 10_000 });
    expect(readJsonObject<{ pid: number; port: number }>(file)).toEqual({ pid: 4242, port: 8080 });
  });

  it('a JSON object cut short is never read: at the bound, the file and what it held are said', () => {
    const file = join(dir, 'cut.json');
    writeFileSync(file, '{"pid":12');
    expect(() => readJsonObject(file)).toThrow(
      `no JSON object in ${file} (content "{\\"pid\\":12")`,
    );
    writeFileSync(file, '');
    expect(() => readJsonObject(file)).toThrow(
      `no JSON object in ${file} (nothing written: the file is empty)`,
    );
  }, 15_000);

  it('what reads as JSON but is not an object (a number, null, an array, a string) is not one', () => {
    const file = join(dir, 'not-object.json');
    for (const text of ['42', 'null', '[1,2]', '"x"']) {
      writeFileSync(file, text);
      expect(() => readJsonObject(file), text).toThrow(
        `no JSON object in ${file} (content ${JSON.stringify(text)})`,
      );
    }
  }, 20_000);
});
