// launch-ledger.ts — where the claims on launch links are recorded.
//
// A launch link (launch-link.ts) is accepted ONCE. The claim that says it was
// used is shared by every process that accepts it, and kept for good: a used
// link is never accepted again, by a restarted dashboard, by a second
// dashboard process, or after the machine's clock moved in any direction.
//
// One place for claims, whatever secret signs the link and whoever started
// the dashboard: one empty file per used link under a folder, named by a hash
// of the link's nonce and created exclusively (`wx`, atomic on every OS,
// across processes). Nothing about the secret's lifetime has to be declared,
// so nothing can be declared wrong or inherited.
//
// An entry is NEVER removed. Removing one has to be decided by the clock
// (has its link expired?), and the clock can be wrong in both directions:
// an entry removed while it runs ahead lets the used link in again once it is
// back, and any record kept to prevent that locks out every new link if it
// was written by a clock far ahead. Kept entries have neither failure.
//
// THE PRICE: the folder gains one empty file per USED link for the life of
// the install (`nodal-agents reset` removes it with the rest of the Nodal
// folder). Ten links a day for ten years is 36,500 empty files. Nothing that
// is not signed can make it grow: the dashboard records a claim only after
// the link's signature and expiry have been verified (apps/web/src/proxy.ts).
// The nonce is 18 random bytes (144 bits, launch-link.ts), so two links never
// share an entry, however many are kept.
//
// A claim that cannot be recorded REJECTS: the caller refuses the link, it
// never accepts one without recording it (invariant #4).
//
// node:crypto, node:fs and node:path only: the dashboard's proxy runs on Node,
// and the repository's scripts import this package's files without a build.

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The entry of one link: a hash of its nonce, so any nonce makes a plain name. */
export function launchClaimName(nonce: string): string {
  return createHash('sha256').update(`nodal:launch-claim:v1|${nonce}`).digest('hex');
}

/** The claims on launch links: one empty file per used link under `dir`, shared by every process. */
export class FileLaunchLedger {
  // A plain field, not a parameter property: Node runs this file without a
  // build (type stripping only), which has no parameter properties.
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * True the first time `nonce` is claimed, false ever after. Rejects when
   * the claim cannot be recorded: the link must then be refused.
   */
  async claim(nonce: string): Promise<boolean> {
    await mkdir(this.dir, { recursive: true });
    try {
      // `wx`: created only if nothing is there. Two processes claiming the
      // same link race on this one call, and exactly one wins.
      await writeFile(join(this.dir, launchClaimName(nonce)), '', { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') return false;
      throw err;
    }
  }
}
