// second-account.test.ts — the proof with a second account, the WRITER half
// (#1217). Its reader half is second-account-reader.test.ts.
//
// Run only by the `standard-account` job of ci-windows.yml, through
// scripts/run-tests-as-standard-account.ps1: it creates two ordinary accounts
// and a local group holding the second one, starts this file as the first
// account and the reader as the second, at the same time, and hands both the
// shared folder and the group (NODAL_SECOND_ACCOUNT_DIR,
// NODAL_SECOND_ACCOUNT_GROUP). Anywhere else, both files skip: they need two
// real accounts, and set permissions for real.
//
// The case it replays was measured on a real installation where a third-party
// tool had set a read entry for its own group on the folders of the profile:
// the folder of Nodal stays readable by that group (Nodal leaves an entry
// someone set, and says it), and every file that carries a secret must stay
// closed to it. Measured on CI Windows (#1217) as well: a handle opened before
// a file's list is set keeps reading what is written later, so a new secret
// file is held with share mode 0 until its own list is set.
//
// The two halves meet through files in the shared folder:
//   writer: `before` (the files of a 0.9.11 installation are there)
//   reader: `before-read` (it read them: the premise holds)
//   writer: `ready` (Nodal opened the folder), then writes the config again
//           and again, then `done`
//   writer: `cut-steps` (how many calls the repair of a key makes), then
//           `cut-0` before the first call and `cut-N` after the N-th
//   reader: `cut-N-read` (it tried the key at that step)
//   either: `writer-failed` / `reader-failed`, with the reason, stops the other.

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodalHomeNotPrivateError, openNodalHome } from '../nodal-instances';
import { NODAL_HOME_FOLDER_NAMES } from '../nodal-home';
import { planPrivacy, type Reading } from '../private-folder';
import { lastGoodCopyPath, replaceStateFile, type StateFileSpec } from '../state-files';

const SHARED = process.env['NODAL_SECOND_ACCOUNT_DIR'];
const GROUP = process.env['NODAL_SECOND_ACCOUNT_GROUP'];
const RUNS_HERE = process.platform === 'win32' && SHARED !== undefined && GROUP !== undefined;

/**
 * How many times the config is written while the reader tries to open it.
 * Each write creates two new secret files (the temporary file and the last good
 * copy's), each held about 32 ms before its list is set (two icacls.exe calls,
 * measured on CI Windows, run 50450365196): 100 windows, about 3 s in all, for
 * a reader that loops without pause. The reader must meet at least one.
 */
const WRITES = 50;

const CONFIG_SPEC: StateFileSpec<{ n: number; s: string }> = {
  label: 'The test config',
  parse: (text) => JSON.parse(text) as { n: number; s: string },
  kind: 'keeps-last-good',
  carriesSecret: true,
  recovery: 'Recover it the test way.',
};

function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

function icacls(...args: string[]): void {
  execFileSync(windowsTool('icacls.exe'), args, { stdio: 'ignore', windowsHide: true });
}

function sddlOf(path: string): string {
  return execFileSync(
    join(windowsTool('WindowsPowerShell'), 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:SDDL_OF).Sddl'],
    { encoding: 'utf-8', windowsHide: true, env: { ...process.env, SDDL_OF: path } },
  ).trim();
}

function accountSid(): string {
  const out = execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf-8',
    windowsHide: true,
  });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim())?.[1];
  if (sid === undefined) throw new Error(`whoami.exe answered: ${out}`);
  return sid;
}

function signal(name: string, text = ''): void {
  writeFileSync(join(SHARED!, name), text);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait for the reader's `name`, bounded; its failure stops the wait. */
async function readerSaid(name: string, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!existsSync(join(SHARED!, name))) {
    const failed = join(SHARED!, 'reader-failed');
    if (existsSync(failed)) throw new Error(`the reader failed: ${readFileSync(failed, 'utf-8')}`);
    if (Date.now() > end) throw new Error(`the reader did not say "${name}" within ${seconds} s`);
    await sleep(50);
  }
}

describe.runIf(RUNS_HERE)(
  'a second account, the writer: a folder another account may read keeps every secret file closed to it @cap:installer-et-demarrer/moteur',
  () => {
    const userHome = (): string => mkdtempSync(join(tmpdir(), 'nodal-user-'));

    it('a read entry set on the folder: Nodal starts and says it; the secret files of 0.9.11 and every new one get their own list', async () => {
      try {
        // The folder as it was read on a real 0.9.11 installation: protected,
        // the account's full control handed down, and the read entry the
        // third-party tool set for its group, handed down too.
        const home = join(SHARED!, 'home');
        mkdirSync(home);
        icacls(home, '/grant:r', `*${accountSid()}:(OI)(CI)F`);
        icacls(home, '/inheritance:r');
        icacls(home, '/grant', `*${GROUP}:(OI)(CI)RX`);
        // Its files as they were: inheriting both entries.
        const config = join(home, 'config.json');
        const key = join(home, 'secrets.key');
        writeFileSync(config, JSON.stringify({ n: 0, s: 'OLD-CONFIG' }));
        writeFileSync(key, 'OLD-KEY');
        // Beyond that installation: an entry set on the key itself for the
        // group, which the two calls leave in place (measured): a third call
        // removes it.
        icacls(key, '/grant', `*${GROUP}:R`);
        const folderBefore = sddlOf(home);
        signal('before');
        await readerSaid('before-read', 240);

        const opened = openNodalHome({ NODALAI_HOME: home }, userHome());
        expect(opened.readableBy).toEqual([expect.objectContaining({ folder: home, who: GROUP })]);
        // The folder untouched, its entry said; the secret files carry their own list.
        expect(sddlOf(home)).toBe(folderBefore);
        expect(folderBefore).toContain(`;;;${GROUP})`);
        for (const f of [config, key]) {
          const sddl = sddlOf(f);
          expect(sddl, f).toMatch(/D:PAI?\(/);
          expect(sddl, f).not.toContain(GROUP);
          expect(sddl, f).not.toMatch(/\(A;[A-Z]*ID/);
        }
        // An ordinary file: what the group may read, the premise of the denials.
        writeFileSync(join(home, 'notes.txt'), 'ORDINARY');
        signal('ready');

        for (let n = 1; n <= WRITES; n += 1) {
          replaceStateFile(config, JSON.stringify({ n, s: `SECRET-${n}` }), CONFIG_SPEC);
        }
        expect(JSON.parse(readFileSync(config, 'utf-8'))).toEqual({
          n: WRITES,
          s: `SECRET-${WRITES}`,
        });
        for (const f of [config, lastGoodCopyPath(config)]) {
          const sddl = sddlOf(f);
          expect(sddl, f).toMatch(/D:PAI?\(/);
          expect(sddl, f).not.toContain(GROUP);
        }
        signal('done');
      } catch (err) {
        signal('writer-failed', err instanceof Error ? err.message : String(err));
        throw err;
      }
    }, 600_000);

    // A repair cut after any of its calls (a tool that fails, or runs past its
    // bound) must leave a secret file at most as open as it was. The folder
    // hands the group a read entry; the key carries its own list plus an entry
    // set on it for the group that grants writing, not reading: the group
    // cannot read it. The calls of Nodal's plan for it are run one at a time,
    // as Nodal runs them (in order, the real icacls.exe), and the reader tries
    // the key before the first, after each, and so after the whole repair.
    it('a secret file repaired call by call: before, between and after its calls, the group never reads it', async () => {
      try {
        const home = join(SHARED!, 'home-cut');
        mkdirSync(home);
        const me = accountSid();
        icacls(home, '/grant:r', `*${me}:(OI)(CI)F`);
        icacls(home, '/inheritance:r');
        icacls(home, '/grant', `*${GROUP}:(OI)(CI)RX`);
        writeFileSync(join(home, 'notes.txt'), 'ORDINARY');
        const key = join(home, 'secrets.key');
        writeFileSync(key, 'CUT-KEY');
        icacls(key, '/grant:r', `*${me}:F`);
        icacls(key, '/inheritance:r');
        icacls(key, '/grant', `*${GROUP}:W`);
        const reading: Reading = {
          me,
          folder: { sddl: sddlOf(home) },
          files: new Map([[key, { sddl: sddlOf(key) }]]),
        };
        const plan = planPrivacy(home, reading);
        if ('refuse' in plan) throw new Error(`Nodal's plan refused the key: ${plan.refuse}`);
        expect(plan.change).toEqual([key]);
        expect(plan.icacls.length).toBeGreaterThan(1);
        signal('cut-steps', String(plan.icacls.length));
        signal('cut-0');
        await readerSaid('cut-0-read', 600);
        for (const [i, call] of plan.icacls.entries()) {
          icacls(...call);
          signal(`cut-${i + 1}`);
          await readerSaid(`cut-${i + 1}-read`, 120);
        }
        const sddl = sddlOf(key);
        expect(sddl).toMatch(/D:PAI?\(/);
        expect(sddl).not.toContain(GROUP);
        expect(readFileSync(key, 'utf-8')).toBe('CUT-KEY');
      } catch (err) {
        signal('writer-failed', err instanceof Error ? err.message : String(err));
        throw err;
      }
    }, 600_000);

    // #1295: every folder of the registry there before Nodal opens its folder
    // (an install of 0.9.11: each inherits the group's read entry), each with a
    // file, and a folder below it where another program set an entry of its
    // own for the group. A folder Nodal did not create sits beside them.
    it('every folder of the registry already there: closed to the group once opened; an entry set below one of them, and a folder Nodal did not create, left as they were', async () => {
      try {
        const home = join(SHARED!, 'home-folders');
        mkdirSync(home);
        icacls(home, '/grant:r', `*${accountSid()}:(OI)(CI)F`);
        icacls(home, '/inheritance:r');
        icacls(home, '/grant', `*${GROUP}:(OI)(CI)RX`);
        for (const name of NODAL_HOME_FOLDER_NAMES) {
          mkdirSync(join(home, name, 'x'), { recursive: true });
          writeFileSync(join(home, name, 'old.txt'), `OLD-${name}`);
          writeFileSync(join(home, name, 'x', 'shared.txt'), `SHARED-${name}`);
          icacls(join(home, name, 'x'), '/grant', `*${GROUP}:(OI)(CI)M`);
        }
        mkdirSync(join(home, 'not-nodal'));
        writeFileSync(join(home, 'not-nodal', 'notes.txt'), 'NOT-NODAL');
        signal('folders-before');
        await readerSaid('folders-before-read', 600);

        const opened = openNodalHome({ NODALAI_HOME: home }, userHome());
        expect(opened.madePrivate.map((c) => c.path).sort()).toEqual(
          NODAL_HOME_FOLDER_NAMES.map((n) => join(home, n)).sort(),
        );
        for (const name of NODAL_HOME_FOLDER_NAMES) {
          expect(sddlOf(join(home, name)), name).toMatch(/D:PAI\(/);
          expect(sddlOf(join(home, name)), name).not.toContain(GROUP);
          expect(sddlOf(join(home, name, 'x')), name).toContain(`;;;${GROUP})`);
        }
        signal('folders-ready');
        await readerSaid('folders-done', 600);
      } catch (err) {
        signal('writer-failed', err instanceof Error ? err.message : String(err));
        throw err;
      }
    }, 900_000);

    it('a modify entry set on the folder: Nodal refuses before writing anything', () => {
      const home = join(SHARED!, 'home-changeable');
      mkdirSync(home);
      const config = join(home, 'config.json');
      writeFileSync(config, JSON.stringify({ n: 0, s: 'OLD-CONFIG' }));
      icacls(home, '/grant', `*${GROUP}:(OI)(CI)M`);
      const before = { home: sddlOf(home), config: sddlOf(config) };
      let err: unknown = null;
      try {
        // As the CLI opens it: its own folders to create. None is created in a
        // folder that is refused.
        openNodalHome({ NODALAI_HOME: home }, userHome(), undefined, {
          create: NODAL_HOME_FOLDER_NAMES,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NodalHomeNotPrivateError);
      expect((err as NodalHomeNotPrivateError).code).toBe('PRIVATE_FOLDER_EXPLICIT_ENTRIES');
      expect((err as Error).message).toContain(GROUP);
      expect({ home: sddlOf(home), config: sddlOf(config) }).toEqual(before);
      expect(readdirSync(home)).toEqual(['config.json']);
      expect(readFileSync(config, 'utf-8')).toBe(JSON.stringify({ n: 0, s: 'OLD-CONFIG' }));
    }, 120_000);
  },
);
