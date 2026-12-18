// launch-ledger.test.ts — a launch link is accepted once by every process that
// holds the secret signing it, for as long as that secret can validate it.
//
// The install's secret outlives every process: its claims live in files under
// the install's home, created exclusively. Proved on the real file system,
// with a second ledger opened on the same folder (a restarted dashboard, a
// second dashboard process) and with REAL concurrent processes.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileLaunchLedger,
  LAUNCH_CLAIM_GRACE_MS,
  MemoryLaunchLedger,
  launchClaimName,
} from '../lib/launch-ledger.ts';
import { LAUNCH_TTL_MS } from '../lib/launch-link.ts';

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const EXP = NOW + LAUNCH_TTL_MS;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function home(): string {
  const d = mkdtempSync(join(tmpdir(), 'launch-claims-'));
  dirs.push(d);
  return d;
}

describe('the install secret: claims shared by every process, kept across restarts @cap:se-connecter/moteur', () => {
  it('a link claimed once is refused by a SECOND ledger opened on the same folder', async () => {
    const dir = join(home(), 'launch-claims');
    expect(await new FileLaunchLedger(dir).claim('nonce-1', EXP, NOW)).toBe(true);
    // The dashboard restarted, or a second dashboard process: a new ledger.
    const again = new FileLaunchLedger(dir);
    expect(await again.claim('nonce-1', EXP, NOW + 1)).toBe(false);
    expect(await again.claim('nonce-2', EXP, NOW + 2)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(
      [launchClaimName('nonce-1'), launchClaimName('nonce-2')].sort(),
    );
  });

  it('claims racing in the same process on separate ledgers: exactly one wins', async () => {
    const dir = join(home(), 'launch-claims');
    const verdicts = await Promise.all(
      Array.from({ length: 16 }, () => new FileLaunchLedger(dir).claim('raced', EXP, NOW)),
    );
    expect(verdicts.filter(Boolean)).toHaveLength(1);
  });

  it('claims racing in SEPARATE processes: exactly one wins', async () => {
    const dir = join(home(), 'launch-claims');
    const ledgerUrl = pathToFileURL(
      fileURLToPath(new URL('../lib/launch-ledger.ts', import.meta.url)),
    ).href;
    const script =
      `const { FileLaunchLedger } = await import(${JSON.stringify(ledgerUrl)});` +
      `process.stdout.write(String(await new FileLaunchLedger(${JSON.stringify(dir)})` +
      `.claim('raced', ${EXP}, ${NOW})));`;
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

  it('a location where nothing can be recorded refuses the claim, loudly', async () => {
    const root = home();
    // A FILE where the folder should be: no entry can be created under it.
    const blocked = join(root, 'launch-claims');
    writeFileSync(blocked, 'in the way');
    await expect(new FileLaunchLedger(blocked).claim('nonce-1', EXP, NOW)).rejects.toThrow();
    await expect(
      new FileLaunchLedger(join(blocked, 'deeper')).claim('nonce-1', EXP, NOW),
    ).rejects.toThrow();
  });

  it('an entry is swept once its link has been expired for the grace, never before', async () => {
    const dir = join(home(), 'launch-claims');
    const ledger = new FileLaunchLedger(dir);
    await ledger.claim('old', EXP, NOW);
    await ledger.claim('recent', EXP + LAUNCH_TTL_MS, NOW + LAUNCH_TTL_MS);
    // At the very end of the grace, the expired link's entry is still there.
    await ledger.sweep(EXP + LAUNCH_CLAIM_GRACE_MS);
    expect(readdirSync(dir).sort()).toEqual(
      [launchClaimName('old'), launchClaimName('recent')].sort(),
    );
    // One instant later it is gone; the other link is still within its time.
    await ledger.sweep(EXP + LAUNCH_CLAIM_GRACE_MS + 1);
    expect(readdirSync(dir)).toEqual([launchClaimName('recent')]);
  });

  it('an entry left empty by a writer that died is swept one TTL and the grace after it was made', async () => {
    const dir = join(home(), 'launch-claims');
    const ledger = new FileLaunchLedger(dir);
    await ledger.claim('kept', EXP, NOW);
    const empty = join(dir, launchClaimName('died'));
    writeFileSync(empty, '');
    const made = new Date(NOW);
    utimesSync(empty, made, made);
    await ledger.sweep(NOW + LAUNCH_TTL_MS + LAUNCH_CLAIM_GRACE_MS);
    expect(readdirSync(dir).sort()).toEqual(
      [launchClaimName('died'), launchClaimName('kept')].sort(),
    );
    await ledger.sweep(NOW + LAUNCH_TTL_MS + LAUNCH_CLAIM_GRACE_MS + 1);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('a per-process secret: claims in that process @cap:se-connecter/moteur', () => {
  it('a nonce is accepted once, and forgotten only after its link has expired and the grace', async () => {
    const ledger = new MemoryLaunchLedger();
    expect(await ledger.claim('n', EXP, NOW)).toBe(true);
    expect(await ledger.claim('n', EXP, NOW + 1)).toBe(false);
    expect(await ledger.claim('m', EXP, NOW + 2)).toBe(true);
    expect(await ledger.claim('n', EXP, EXP + LAUNCH_CLAIM_GRACE_MS)).toBe(false);
    expect(await ledger.claim('n', EXP, EXP + LAUNCH_CLAIM_GRACE_MS + 1)).toBe(true);
  });
});
