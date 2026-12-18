// rename-with-retry.ts — un renommage qui survit au verrou passager d'un autre
// programme (Windows), et seulement à lui.
//
// Sous Windows, un antivirus, l'indexeur ou une sauvegarde ouvrent un fichier
// ou un dossier neuf pendant quelques millisecondes ; un `rename` qui tombe à
// ce moment-là échoue avec EPERM, EACCES ou EBUSY. Ce n'est pas une panne : le
// renommage est retenté, dans une borne NOMMÉE (`RENAME_RETRY_MS`). Passé la
// borne, l'erreur du système sort telle quelle (invariant #4) : un fichier
// tenu durablement est le fait de quelqu'un, pas un hasard. Toute autre erreur
// sort au premier essai. Hors Windows ces codes ne viennent pas d'un verrou
// passager : rien n'est retenté.
//
// Une seule fonction pour tout le dépôt : les fichiers d'état (state-files.ts)
// et la mise en place d'un dossier créé à côté de sa cible (la base de données)
// passent par ici.

import { renameSync } from 'node:fs';

/** How long a rename refused by a transient lock (Windows) is tried again, in ms. */
export const RENAME_RETRY_MS = 3_000;

/** The codes Windows answers while another program holds the file or folder open. */
const TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export interface RenameWithRetryOptions {
  /** The bound, in ms (default `RENAME_RETRY_MS`). */
  readonly budgetMs?: number;
  /** Whether a transient code is tried again (default: on Windows only). */
  readonly retryTransient?: boolean;
  /** The rename itself (tests). */
  readonly rename?: (from: string, to: string) => void;
}

/**
 * The system the files are on, read once at load: a test that pretends to be
 * another platform (to exercise a process-table branch) does not change it.
 */
const HOST_IS_WINDOWS = process.platform === 'win32';

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Rename `from` to `to`, synchronously. A refusal Windows answers while
 * another program holds one of them (EPERM, EACCES, EBUSY) is tried again with
 * a growing pause until the bound; past it, or for any other error, the
 * system's error is thrown as it is.
 */
export function renameWithRetry(from: string, to: string, opts: RenameWithRetryOptions = {}): void {
  const rename = opts.rename ?? renameSync;
  const retry = opts.retryTransient ?? HOST_IS_WINDOWS;
  const deadline = Date.now() + (opts.budgetMs ?? RENAME_RETRY_MS);
  let wait = 10;
  for (;;) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!retry || code === undefined || !TRANSIENT_CODES.has(code) || Date.now() >= deadline) {
        throw err;
      }
      sleepSync(Math.min(wait, Math.max(1, deadline - Date.now())));
      wait = Math.min(wait * 2, 250);
    }
  }
}
