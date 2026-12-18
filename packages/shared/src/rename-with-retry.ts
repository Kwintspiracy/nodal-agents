// rename-with-retry.ts — une opération sur un fichier qui survit au verrou
// passager d'un autre programme (Windows), et seulement à lui : UNE politique,
// écrite une fois (`retryTransientHold`), dont le renommage est le premier
// usage et le retrait d'un fichier de verrou (owned-lock.ts) le second.
//
// Sous Windows, un antivirus, l'indexeur ou une sauvegarde ouvrent un fichier
// ou un dossier neuf pendant quelques millisecondes ; un `rename` (ou un
// retrait, une lecture) qui tombe à ce moment-là échoue avec EPERM, EACCES ou
// EBUSY. Ce n'est pas une panne : le
// renommage est retenté, dans une borne NOMMÉE (`RENAME_RETRY_MS`). Passé la
// borne, l'erreur du système sort telle quelle (invariant #4) : un fichier
// tenu durablement est le fait de quelqu'un, pas un hasard. Toute autre erreur
// sort au premier essai. Hors Windows ces codes ne viennent pas d'un verrou
// passager : rien n'est retenté.
//
// Une seule politique pour tout le dépôt : les fichiers d'état
// (state-files.ts), la mise en place d'un dossier créé à côté de sa cible (la
// base de données) et le retrait d'un fichier de verrou passent par ici.

import { renameSync } from 'node:fs';

/** How long an operation refused by a transient lock (Windows) is tried again, in ms. */
export const RENAME_RETRY_MS = 3_000;

/** The codes Windows answers while another program holds the file or folder open. */
const TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export interface TransientHoldOptions {
  /** The bound, in ms (default `RENAME_RETRY_MS`). */
  readonly budgetMs?: number;
  /** Whether a transient code is tried again (default: on Windows only). */
  readonly retryTransient?: boolean;
}

export interface RenameWithRetryOptions extends TransientHoldOptions {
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
 * Run `op`, synchronously, and return what it returns. A refusal Windows
 * answers while another program holds the file (EPERM, EACCES, EBUSY) is tried
 * again with a growing pause until the bound; past it, or for any other error,
 * the system's error is thrown as it is. It blocks the thread for at most the
 * bound (plus the last try).
 */
export function retryTransientHold<T>(op: () => T, opts: TransientHoldOptions = {}): T {
  const retry = opts.retryTransient ?? HOST_IS_WINDOWS;
  const deadline = Date.now() + (opts.budgetMs ?? RENAME_RETRY_MS);
  let wait = 10;
  for (;;) {
    try {
      return op();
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

/** Rename `from` to `to` under `retryTransientHold`. */
export function renameWithRetry(from: string, to: string, opts: RenameWithRetryOptions = {}): void {
  const rename = opts.rename ?? renameSync;
  retryTransientHold(() => rename(from, to), opts);
}
