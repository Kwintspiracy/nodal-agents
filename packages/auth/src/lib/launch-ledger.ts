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

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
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
   * True the first time `nonce` is claimed, false after. Rejects when the
   * claim cannot be recorded: the link must then be refused.
   */
  async claim(nonce: string, expiresAt: number, now: number): Promise<boolean> {
    await mkdir(this.dir, { recursive: true });
    await this.sweep(now);
    try {
      // `wx`: created only if nothing is there. Two processes claiming the
      // same link race on this one call, and exactly one wins.
      await writeFile(join(this.dir, launchClaimName(nonce)), String(expiresAt), { flag: 'wx' });
      return true;
    } catch (err) {
      if (codeOf(err) === 'EEXIST') return false;
      throw err;
    }
  }

  /** Removes the entries whose link has been expired for longer than the grace. */
  async sweep(now: number): Promise<void> {
    for (const name of await readdir(this.dir)) {
      if (!ENTRY.test(name)) continue;
      const path = join(this.dir, name);
      let expiresAt: number;
      try {
        const text = await readFile(path, 'utf8');
        // An entry another process is writing reads empty for an instant
        // (`wx` creates, then writes), and one whose writer died stays so: its
        // link expired at the latest one TTL after the file was created.
        expiresAt = /^\d+$/.test(text) ? Number(text) : (await stat(path)).mtimeMs + LAUNCH_TTL_MS;
      } catch (err) {
        if (codeOf(err) === 'ENOENT') continue; // swept by another process
        throw err;
      }
      if (expiresAt + LAUNCH_CLAIM_GRACE_MS < now) {
        await unlink(path).catch((err: unknown) => {
          if (codeOf(err) !== 'ENOENT') throw err;
        });
      }
    }
  }
}
