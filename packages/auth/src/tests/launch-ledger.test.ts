// launch-ledger.test.ts — a launch link is accepted once by every process that
// holds the secret signing it, for as long as it can be validated.
//
// Claims live in files under one folder, created exclusively, whatever secret
// signs the link. Proved on the real file system,
// with a second ledger opened on the same folder (a restarted dashboard, a
// second dashboard process) and with REAL concurrent processes.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileLaunchLedger, LAUNCH_CLAIM_GRACE_MS, launchClaimName } from '../lib/launch-ledger.ts';
import { LAUNCH_TTL_MS } from '../lib/launch-link.ts';

// Every file operation of the ledger, in order: what a sweep does first.
const fsLog = vi.hoisted(() => [] as string[]);
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const name = (p: unknown): string => String(p).split(/[\\/]/).pop() ?? '';
  return {
    ...real,
    writeFile: (async (path: string, ...rest: unknown[]) => {
      fsLog.push(`write ${name(path)}`);
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(path, ...rest);
    }) as typeof real.writeFile,
    unlink: (async (path: string) => {
      fsLog.push(`unlink ${name(path)}`);
      return real.unlink(path);
    }) as typeof real.unlink,
  };
});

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

const ENTRY = /^[0-9a-f]{64}$/;
/** The entries of links in `dir`, without the floor. */
const entries = (dir: string): string[] =>
  readdirSync(dir)
    .filter((n) => ENTRY.test(n))
    .sort();
/** The floors in `dir`, as numbers. */
const floors = (dir: string): number[] =>
  readdirSync(dir)
    .filter((n) => n.startsWith('floor-'))
    .map((n) => Number(n.slice('floor-'.length)))
    .sort((a, b) => a - b);

describe('claims shared by every process, kept across restarts @cap:se-connecter/moteur', () => {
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
    expect(entries(dir)).toEqual([launchClaimName('old'), launchClaimName('recent')].sort());
    expect(floors(dir)).toEqual([]);
    // One instant later it is gone; the other link is still within its time.
    await ledger.sweep(EXP + LAUNCH_CLAIM_GRACE_MS + 1);
    expect(entries(dir)).toEqual([launchClaimName('recent')]);
    expect(floors(dir)).toEqual([EXP]);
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
    expect(entries(dir)).toEqual([launchClaimName('died'), launchClaimName('kept')].sort());
    await ledger.sweep(NOW + LAUNCH_TTL_MS + LAUNCH_CLAIM_GRACE_MS + 1);
    expect(entries(dir)).toEqual([]);
    // The empty entry enters the floor by the expiry that decided its removal.
    expect(floors(dir)).toEqual([NOW + LAUNCH_TTL_MS]);
  });
});

describe('a used link stays used whatever the clock does @cap:se-connecter/moteur', () => {
  const HOUR = 3_600_000;
  const MIN = 60_000;

  it('the clock jumps ahead, a claim sweeps, the clock comes back: the used links are refused', async () => {
    const dir = join(home(), 'launch-claims');
    const ledger = new FileLaunchLedger(dir);
    // Two links used at T, expiring at different times.
    expect(await ledger.claim('used-a', NOW + 5 * MIN, NOW)).toBe(true);
    expect(await ledger.claim('used-b', EXP, NOW)).toBe(true);
    // The clock is eight hours ahead for a moment; another link is claimed,
    // which sweeps both entries.
    expect(await ledger.claim('far', NOW + 8 * HOUR + LAUNCH_TTL_MS, NOW + 8 * HOUR)).toBe(true);
    expect(entries(dir)).toEqual([launchClaimName('far')]);
    // Back to T + 3 min: both used links verify again. Neither is accepted.
    expect(await ledger.claim('used-b', EXP, NOW + 3 * MIN)).toBe(false);
    expect(await ledger.claim('used-a', NOW + 5 * MIN, NOW + 3 * MIN)).toBe(false);
    // A second ledger on the folder (a restart, another process) says the same.
    expect(await new FileLaunchLedger(dir).claim('used-b', EXP, NOW + 4 * MIN)).toBe(false);
  });

  it('after the clock is back, a link made then is accepted; one made before the jump that expires under the floor is refused', async () => {
    const dir = join(home(), 'launch-claims');
    const ledger = new FileLaunchLedger(dir);
    await ledger.claim('used', EXP, NOW);
    await ledger.claim('far', NOW + 8 * HOUR + LAUNCH_TTL_MS, NOW + 8 * HOUR);
    const back = NOW + 3 * MIN;
    expect(await ledger.claim('made-after', back + LAUNCH_TTL_MS, back)).toBe(true);
    // Made before the jump, never used, expiring at the floor: whether it was
    // used cannot be known any more. Refused; the person asks for another.
    expect(await ledger.claim('made-before', EXP, back)).toBe(false);
  });

  it('a clock that only moves forward refuses no valid link, in any order of use, over many cycles', async () => {
    const dir = join(home(), 'launch-claims');
    let now = NOW;
    for (let cycle = 0; cycle < 40; cycle++) {
      const ledger = new FileLaunchLedger(dir); // a new process now and then
      // Two links made now, the second expiring later, used in reverse order.
      const early = now + LAUNCH_TTL_MS;
      const late = now + 2 * MIN + LAUNCH_TTL_MS;
      now += 2 * MIN;
      expect(await ledger.claim(`late-${cycle}`, late, now)).toBe(true);
      now += 30_000;
      expect(await ledger.claim(`early-${cycle}`, early, now)).toBe(true);
      expect(await ledger.claim(`early-${cycle}`, early, now)).toBe(false);
      now += 3 * MIN;
    }
    // The folder stays bounded: only the links still within their time and
    // their grace, and a single floor.
    expect(entries(dir).length).toBeLessThanOrEqual(10);
    expect(floors(dir)).toHaveLength(1);
  });

  it('ledgers sweeping the same folder at once: the floor never goes down, and covers every entry removed', async () => {
    const dir = join(home(), 'launch-claims');
    const seed = new FileLaunchLedger(dir);
    const expiries = Array.from({ length: 24 }, (_, i) => NOW + i * MIN);
    for (const [i, exp] of expiries.entries()) await seed.claim(`n-${i}`, exp, NOW - LAUNCH_TTL_MS);
    let seen = 0;
    for (let round = 0; round < 6; round++) {
      // Sweeps at different clocks, all racing on the same folder.
      await Promise.all(
        Array.from({ length: 8 }, (_, k) =>
          new FileLaunchLedger(dir).sweep(NOW + LAUNCH_CLAIM_GRACE_MS + (round * 8 + k) * 2 * MIN),
        ),
      );
      // Racing sweeps may each leave the floor they made; the highest counts.
      const floor = Math.max(0, ...floors(dir));
      expect(floor).toBeGreaterThanOrEqual(seen);
      seen = floor;
      const left = new Set(entries(dir));
      for (const [i, exp] of expiries.entries()) {
        if (!left.has(launchClaimName(`n-${i}`))) expect(exp).toBeLessThanOrEqual(floor);
      }
    }
    expect(entries(dir)).toEqual([]);
    // The next sweep alone leaves the highest floor only: the folder stays bounded.
    await new FileLaunchLedger(dir).sweep(NOW + 4 * HOUR);
    expect(floors(dir)).toEqual([expiries.at(-1)]);
  });

  it('a sweep records the floor before it removes the first entry', async () => {
    const dir = join(home(), 'launch-claims');
    const ledger = new FileLaunchLedger(dir);
    await ledger.claim('a', EXP, NOW);
    await ledger.claim('b', EXP + MIN, NOW);
    fsLog.length = 0;
    await ledger.sweep(EXP + 2 * MIN + LAUNCH_CLAIM_GRACE_MS);
    const firstUnlink = fsLog.findIndex((op) => op.startsWith('unlink '));
    expect(firstUnlink).toBeGreaterThan(-1);
    expect(fsLog.indexOf(`write floor-${EXP + MIN}`)).toBeGreaterThan(-1);
    expect(fsLog.indexOf(`write floor-${EXP + MIN}`)).toBeLessThan(firstUnlink);
  });
});
