// launch-ledger.ts — where the claims on launch links are recorded.
//
// A launch link (launch-link.ts) is accepted ONCE. The claim that says it was
// used must live at least as long as the link can be validated, and be shared
// by every process that accepts it. Otherwise a used link is accepted again by
// a restarted dashboard, or by a second dashboard process, until it expires.
//
// So there is one place for claims, whatever secret signs the link and
// whoever started the dashboard: one file per link under a folder, created
// exclusively (`wx`, atomic on every OS, across processes), kept across
// restarts, swept once its link has expired. Nothing about the secret's
// lifetime has to be declared, so nothing can be declared wrong or inherited.
//
// Sweeping an entry must never make its link acceptable again, whatever the
// clock does. The clock is not a fact that only moves forward (a manual
// change, a sync correction, a resumed VM): a sweep run while it is ahead
// removes entries of links that verify again once it is back. So before it
// removes anything, a sweep durably records a FLOOR, the highest expiry it
// removes (an empty `floor-<expiry>` file, created with `wx`; the floor is the
// highest such name, and a lower one is removed only once a higher one
// exists). A link that expires at or under the floor is refused: its entry
// may have been swept, so whether it was used cannot be known. In normal
// operation this refuses nothing valid: an entry is swept a grace after its
// link expired, so every link under the floor has expired already.
//
// A claim that cannot be recorded REJECTS: the caller refuses the link, it
// never accepts one without recording it (invariant #4).
//
// node:crypto, node:fs and node:path only: the dashboard's proxy runs on Node,
// and the repository's scripts import this package's files without a build.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LAUNCH_TTL_MS } from './launch-link.ts';

/**
 * How long an entry outlives its link. A process that verified a link just
 * before its expiry may record the claim just after: an entry swept at the
 * very moment the link expired would let it be claimed again.
 */
export const LAUNCH_CLAIM_GRACE_MS = 60_000;

/** The entry of one link: a hash of its nonce, so any nonce makes a plain name. */
export function launchClaimName(nonce: string): string {
  return createHash('sha256').update(`nodal:launch-claim:v1|${nonce}`).digest('hex');
}

const ENTRY = /^[0-9a-f]{64}$/;
const FLOOR = /^floor-(\d+)$/;

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** The highest floor among `names`, 0 when there is none. */
function floorOf(names: readonly string[]): number {
  let floor = 0;
  for (const name of names) {
    const m = FLOOR.exec(name);
    if (m) floor = Math.max(floor, Number(m[1]));
  }
  return floor;
}

/**
 * A file another process is removing: gone (ENOENT), or, on Windows, pending
 * deletion (EPERM until its last handle closes). Leaving such a file to the
 * next sweep is the safe side: an entry left keeps its link used. A folder
 * that really refuses writes still fails loud, on the claim's own `wx`.
 */
function beingRemoved(err: unknown): boolean {
  const code = codeOf(err);
  return code === 'ENOENT' || (process.platform === 'win32' && code === 'EPERM');
}

async function removeIfThere(path: string): Promise<void> {
  await unlink(path).catch((err: unknown) => {
    if (!beingRemoved(err)) throw err;
  });
}

/** The claims on launch links: one file per link under `dir`, shared by every process. */
export class FileLaunchLedger {
  // A plain field, not a parameter property: Node runs this file without a
  // build (type stripping only), which has no parameter properties.
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * True the first time `nonce` is claimed, false after, and false for a link
   * that expires at or under the floor. Rejects when the claim cannot be
   * recorded: the link must then be refused.
   */
  async claim(nonce: string, expiresAt: number, now: number): Promise<boolean> {
    await mkdir(this.dir, { recursive: true });
    await this.sweep(now);
    try {
      // `wx`: created only if nothing is there. Two processes claiming the
      // same link race on this one call, and exactly one wins.
      await writeFile(join(this.dir, launchClaimName(nonce)), String(expiresAt), { flag: 'wx' });
    } catch (err) {
      if (codeOf(err) === 'EEXIST') return false;
      throw err;
    }
    // Read AFTER the entry exists: an entry of this link swept before it was
    // created was swept under a floor that is already there to be read.
    return expiresAt > floorOf(await readdir(this.dir));
  }

  /** Removes the entries whose link has been expired for longer than the grace. */
  async sweep(now: number): Promise<void> {
    const names = await readdir(this.dir);
    const expired: string[] = [];
    let highest = 0;
    for (const name of names) {
      if (!ENTRY.test(name)) continue;
      const path = join(this.dir, name);
      let expiresAt: number;
      try {
        const text = await readFile(path, 'utf8');
        // An entry another process is writing reads empty for an instant
        // (`wx` creates, then writes), and one whose writer died stays so: its
        // link expired at the latest one TTL after the file was created.
        expiresAt = /^\d+$/.test(text)
          ? Number(text)
          : Math.ceil((await stat(path)).mtimeMs) + LAUNCH_TTL_MS;
      } catch (err) {
        if (beingRemoved(err)) continue; // swept by another process
        throw err;
      }
      if (expiresAt + LAUNCH_CLAIM_GRACE_MS < now) {
        expired.push(path);
        highest = Math.max(highest, expiresAt);
      }
    }
    const known = Math.max(floorOf(names), highest);
    if (highest > floorOf(names)) {
      // Recorded BEFORE the first entry goes: from here on, every link this
      // sweep may remove is refused.
      try {
        await writeFile(join(this.dir, `floor-${highest}`), '', { flag: 'wx' });
      } catch (err) {
        if (codeOf(err) !== 'EEXIST') throw err;
      }
    }
    for (const path of expired) await removeIfThere(path);
    // A lower floor says nothing the one known to exist does not.
    for (const name of names) {
      const m = FLOOR.exec(name);
      if (m && Number(m[1]) < known) await removeIfThere(join(this.dir, name));
    }
  }
}
