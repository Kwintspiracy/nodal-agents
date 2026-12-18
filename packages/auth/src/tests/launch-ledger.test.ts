// launch-ledger.test.ts — a launch link is accepted once, ever, by every
// process that holds the secret signing it.
//
// Claims live in empty files under one folder, created exclusively and never
// removed, whatever secret signs the link and whatever the clock says. Proved
// on the real file system, with a second ledger opened on the same folder (a
// restarted dashboard, a second dashboard process) and with REAL concurrent
// processes.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FileLaunchLedger, launchClaimName } from '../lib/launch-ledger.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function claimsDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'launch-claims-'));
  dirs.push(d);
  return join(d, 'launch-claims');
}

describe('a claimed link stays refused, for good @cap:se-connecter/moteur', () => {
  it('whatever happens in between: other links claimed, a second ledger, a restart', async () => {
    const dir = claimsDir();
    // The claim knows no time: nothing the clock does can change its answer.
    expect(FileLaunchLedger.prototype.claim.length).toBe(1);
    expect(await new FileLaunchLedger(dir).claim('used')).toBe(true);
    const other = new FileLaunchLedger(dir); // a second dashboard process
    for (let i = 0; i < 20; i++) expect(await other.claim(`other-${i}`)).toBe(true);
    expect(await other.claim('used')).toBe(false);
    // The dashboard restarted: a new ledger on the same folder.
    expect(await new FileLaunchLedger(dir).claim('used')).toBe(false);
    expect(await new FileLaunchLedger(dir).claim('other-7')).toBe(false);
  });

  it('M links claimed leave M entries, and no later claim removes one', async () => {
    const dir = claimsDir();
    const ledger = new FileLaunchLedger(dir);
    const first = Array.from({ length: 30 }, (_, i) => `first-${i}`);
    for (const n of first) await ledger.claim(n);
    const after = first.map(launchClaimName).sort();
    expect(readdirSync(dir).sort()).toEqual(after);
    // Many claims later, from other ledgers, accepted or refused.
    for (let i = 0; i < 30; i++) {
      await new FileLaunchLedger(dir).claim(`later-${i}`);
      await new FileLaunchLedger(dir).claim(first[i] as string);
    }
    const names = readdirSync(dir);
    expect(names).toHaveLength(60);
    for (const entry of after) expect(names).toContain(entry);
  });

  it('a new link is accepted whatever the folder holds from a clock that was wrong', async () => {
    // What an earlier ledger, run while the clock was a year ahead, left
    // behind: entries carrying far-future expiries, and a floor of that time.
    const dir = claimsDir();
    const yearAhead = Date.now() + 365 * 24 * 3_600_000;
    await new FileLaunchLedger(dir).claim('made-while-ahead');
    writeFileSync(join(dir, launchClaimName('ahead-2')), String(yearAhead));
    writeFileSync(join(dir, `floor-${yearAhead}`), '');
    expect(await new FileLaunchLedger(dir).claim('fresh-after-fix')).toBe(true);
    expect(await new FileLaunchLedger(dir).claim('made-while-ahead')).toBe(false);
    expect(await new FileLaunchLedger(dir).claim('ahead-2')).toBe(false);
  });
});

describe('claims racing on the same folder: exactly one wins @cap:se-connecter/moteur', () => {
  it('in one process, on separate ledgers', async () => {
    const dir = claimsDir();
    const verdicts = await Promise.all(
      Array.from({ length: 16 }, () => new FileLaunchLedger(dir).claim('raced')),
    );
    expect(verdicts.filter(Boolean)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([launchClaimName('raced')]);
  });

  it('in SEPARATE processes', async () => {
    const dir = claimsDir();
    const ledgerUrl = pathToFileURL(
      fileURLToPath(new URL('../lib/launch-ledger.ts', import.meta.url)),
    ).href;
    const script =
      `const { FileLaunchLedger } = await import(${JSON.stringify(ledgerUrl)});` +
      `process.stdout.write(String(await new FileLaunchLedger(${JSON.stringify(dir)})` +
      `.claim('raced')));`;
    const run = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (b: Buffer) => (out += b.toString()));
        child.stderr.on('data', (b: Buffer) => (err += b.toString()));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(err))));
      });
    const verdicts = await Promise.all(Array.from({ length: 6 }, run));
    expect(verdicts.sort()).toEqual(['false', 'false', 'false', 'false', 'false', 'true']);
  }, 60_000);
});

describe('a claim that cannot be recorded is refused, loudly @cap:se-connecter/moteur', () => {
  it('a file where the folder should be, or under it: the claim rejects', async () => {
    const blocked = claimsDir();
    writeFileSync(blocked, 'in the way');
    await expect(new FileLaunchLedger(blocked).claim('nonce-1')).rejects.toThrow();
    await expect(new FileLaunchLedger(join(blocked, 'deeper')).claim('nonce-1')).rejects.toThrow();
  });
});
