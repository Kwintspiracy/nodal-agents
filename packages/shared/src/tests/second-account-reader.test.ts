// second-account-reader.test.ts — the proof with a second account, the READER
// half (#1217). Runs as the second account, member of the group the writer
// gave a read entry on the folder of Nodal; the why, the job that runs it and
// how the two halves meet: second-account.test.ts.
//
// What it proves, as that account:
//   - before Nodal opened the folder, it read the secret files of a 0.9.11
//     installation (the premise: without it the denials below prove nothing);
//   - while the writer writes the config again and again, every opening of a
//     file that carries a secret (the config, its last good copy, the key, the
//     temporary file each write creates) fails: no byte of a secret is read.
//     Some of those openings fail with EBUSY: the reader reached a new file
//     while it was held, before its list was set, when the folder's entry
//     still let it in, which is the window a held handle would otherwise read;
//   - afterwards, it reads an ordinary file of the folder (its entry works),
//     and is refused every secret file;
//   - while the writer repairs a key call by call, before the first call,
//     after each and after the last, it never reads that key, and reads an
//     ordinary file beside it.

import { describe, expect, it } from 'vitest';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastGoodCopyPath } from '../state-files';
import { NODAL_HOME_FOLDER_NAMES } from '../nodal-home';

const SHARED = process.env['NODAL_SECOND_ACCOUNT_DIR'];
const RUNS_HERE =
  process.platform === 'win32' &&
  SHARED !== undefined &&
  process.env['NODAL_SECOND_ACCOUNT_GROUP'] !== undefined;

/** The files that carry a secret, and the temporary files their writes create. */
const SECRET_NAME = /^(?:config\.json|secrets\.key)/;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait for the writer's `name`, bounded; its failure stops the wait. */
async function writerSaid(name: string, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!existsSync(join(SHARED!, name))) {
    const failed = join(SHARED!, 'writer-failed');
    if (existsSync(failed)) throw new Error(`the writer failed: ${readFileSync(failed, 'utf-8')}`);
    if (Date.now() > end) throw new Error(`the writer did not say "${name}" within ${seconds} s`);
    await sleep(50);
  }
}

/** Open `path` for reading: its text, or the code the opening failed with. */
function tryToRead(path: string): { text: string } | { code: string } {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    return { code: (err as NodeJS.ErrnoException).code ?? String(err) };
  }
  try {
    return { text: readFileSync(fd, 'utf-8') };
  } finally {
    closeSync(fd);
  }
}

describe.runIf(RUNS_HERE)(
  'a second account, the reader: the folder of Nodal it may read never hands it a secret @cap:installer-et-demarrer/moteur',
  () => {
    it('it read the 0.9.11 files before; while the config is written and after, it opens no secret file, and reads an ordinary one', async () => {
      try {
        const home = join(SHARED!, 'home');
        const config = join(home, 'config.json');
        const key = join(home, 'secrets.key');

        await writerSaid('before', 300);
        const before = { config: tryToRead(config), key: tryToRead(key) };
        writeFileSync(join(SHARED!, 'before-read'), '');
        expect(before).toEqual({
          config: { text: JSON.stringify({ n: 0, s: 'OLD-CONFIG' }) },
          key: { text: 'OLD-KEY' },
        });

        await writerSaid('ready', 300);
        const read: string[] = [];
        const refused = new Map<string, number>();
        const end = Date.now() + 300_000;
        while (!existsSync(join(SHARED!, 'done'))) {
          const failed = join(SHARED!, 'writer-failed');
          if (existsSync(failed)) {
            throw new Error(`the writer failed: ${readFileSync(failed, 'utf-8')}`);
          }
          if (Date.now() > end) throw new Error('the writer did not say "done" within 300 s');
          let names: string[] = [];
          try {
            names = readdirSync(home);
          } catch (err) {
            refused.set(`readdir ${(err as NodeJS.ErrnoException).code}`, 1);
          }
          for (const name of names.filter((n) => SECRET_NAME.test(n))) {
            const got = tryToRead(join(home, name));
            if ('text' in got) read.push(`${name}: ${got.text}`);
            else if (got.code !== 'ENOENT') refused.set(got.code, (refused.get(got.code) ?? 0) + 1);
          }
          await new Promise((r) => setImmediate(r));
        }
        // Printed, the outcomes the job's log keeps.
        console.warn(
          `while the config was written: ${read.length} secret file(s) read; refused: ` +
            JSON.stringify(Object.fromEntries(refused)),
        );
        expect(read).toEqual([]);
        expect(refused.get('EBUSY') ?? 0).toBeGreaterThan(0);

        expect(tryToRead(join(home, 'notes.txt'))).toEqual({ text: 'ORDINARY' });
        for (const f of [config, lastGoodCopyPath(config), key]) {
          expect(tryToRead(f), f).toEqual({ code: expect.stringMatching(/^(?:EPERM|EACCES)$/) });
        }
      } catch (err) {
        writeFileSync(
          join(SHARED!, 'reader-failed'),
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
    }, 900_000);

    it('a secret file repaired call by call: it never reads it, before, between or after the calls', async () => {
      try {
        const home = join(SHARED!, 'home-cut');
        await writerSaid('cut-steps', 600);
        const steps = Number(readFileSync(join(SHARED!, 'cut-steps'), 'utf-8'));
        expect(steps).toBeGreaterThan(1);
        const seen: string[] = [];
        for (let i = 0; i <= steps; i += 1) {
          await writerSaid(`cut-${i}`, 300);
          const got = tryToRead(join(home, 'secrets.key'));
          seen.push(`${i}: ${'text' in got ? `read ${got.text}` : got.code}`);
          if (i === 0) expect(tryToRead(join(home, 'notes.txt'))).toEqual({ text: 'ORDINARY' });
          writeFileSync(join(SHARED!, `cut-${i}-read`), '');
        }
        // Printed, the outcomes the job's log keeps.
        console.warn(`the key, before the repair and after each of its calls: ${seen.join('; ')}`);
        expect(seen).toEqual(
          Array.from({ length: steps + 1 }, (_, i) =>
            expect.stringMatching(new RegExp(`^${i}: (EPERM|EACCES)$`)),
          ),
        );
      } catch (err) {
        writeFileSync(
          join(SHARED!, 'reader-failed'),
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
    }, 900_000);

    it('every folder of the registry: its file read before Nodal opened its folder, refused after; what was set below it, and a folder Nodal did not create, still read', async () => {
      try {
        const home = join(SHARED!, 'home-folders');
        const outcome = (p: string): string => {
          const got = tryToRead(p);
          return 'text' in got ? got.text : got.code;
        };
        await writerSaid('folders-before', 900);
        // The premise: each folder hands the group the read entry of its parent.
        expect(NODAL_HOME_FOLDER_NAMES.map((n) => outcome(join(home, n, 'old.txt')))).toEqual(
          NODAL_HOME_FOLDER_NAMES.map((n) => `OLD-${n}`),
        );
        writeFileSync(join(SHARED!, 'folders-before-read'), '');
        await writerSaid('folders-ready', 600);
        const seen = NODAL_HOME_FOLDER_NAMES.map(
          (n) =>
            `${n}: ${outcome(join(home, n, 'old.txt'))} / ${outcome(join(home, n, 'x', 'shared.txt'))}`,
        );
        const beside = outcome(join(home, 'not-nodal', 'notes.txt'));
        // Printed, the outcomes the job's log keeps.
        console.warn(
          `the folders of the registry, old file / file below: ${seen.join('; ')}; not created by Nodal: ${beside}`,
        );
        expect(seen).toEqual(
          NODAL_HOME_FOLDER_NAMES.map((n) =>
            expect.stringMatching(new RegExp(`^${n}: (EPERM|EACCES) / SHARED-${n}$`)),
          ),
        );
        expect(beside).toBe('NOT-NODAL');
        writeFileSync(join(SHARED!, 'folders-done'), '');
      } catch (err) {
        writeFileSync(
          join(SHARED!, 'reader-failed'),
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
    }, 900_000);
  },
);
