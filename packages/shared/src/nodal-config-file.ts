// nodal-config-file.ts — the ONE way `config.json` is written.
//
// POURQUOI (revue de #1251, passe 2). Deux programmes écrivent ce fichier : le
// CLI (`up` : config par défaut, secrets ajoutés, ports déplacés, mot de passe
// de la base ; `init`) et le tableau de bord (Réglages → Sécurité, Réseau).
// Chacun lisait le fichier, gardait l'objet en mémoire, et le réécrivait ENTIER
// plus tard. Le tableau de bord qui enregistre un réglage pendant que `up`
// démarre effaçait le mot de passe que `up` venait d'écrire — et la base,
// créée avec lui, refusait ensuite tout démarrage. Dans l'autre sens, `up`
// effaçait le réglage. Un verrou autour du seul mot de passe n'aurait rien
// réglé pour le reste : c'est la façon d'écrire qui était fausse.
//
// LA FORME, pour tout écrivain, sans exception :
//   1. un verrou exclusif COURT, à côté du fichier (`config.json.lock`, créé
//      par `createFileExclusive`) ;
//   2. le fichier relu DANS le verrou ;
//   3. une mutation appliquée à ce qu'on vient de lire : elle ne nomme que les
//      champs qu'elle change, et peut répondre « rien à changer » ;
//   4. écriture dans un fichier temporaire du même dossier, réservé au seul
//      propriétaire (mode 0600 ; ACL Windows posée AVANT le renommage), puis
//      renommage atomique : un lecteur voit l'ancien fichier entier ou le
//      nouveau, jamais un morceau ; une écriture coupée laisse l'ancien ;
//   5. verrou relâché.
// Personne n'écrit plus un objet lu plus tôt : ce qui change est décidé sur ce
// que le fichier contient au moment d'écrire.
//
// L'ORDRE DES VERROUS est unique : le verrou de démarrage du CLI
// (apps/cli/src/lib/start-lock.ts), puis celui-ci. Le tableau de bord ne prend
// que celui-ci. Il n'est tenu que le temps de relire et d'écrire : pas d'attente
// longue derrière lui. Trouvé pris, il est attendu au plus `waitMs` (5 s), puis
// l'écriture s'arrête sur CONFIG_LOCK_HELD, qui nomme le fichier et son
// détenteur, et dit s'il vit encore. Un détenteur mort n'est PAS remplacé
// d'office : la fenêtre où il a pu mourir dure quelques millisecondes, et le
// message dit quel fichier retirer (invariant #4).

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createFileExclusive } from './exclusive-create';

/** Ce que rend une mutation qui n'a rien à changer : rien n'est écrit. */
export const UNCHANGED: unique symbol = Symbol('nodal-config-unchanged');

export type ConfigObject = Record<string, unknown>;

/**
 * Ce qu'on écrit, décidé sur ce que le fichier contient À CET INSTANT (`null`
 * quand il n'existe pas). Rend l'objet entier à écrire — en pratique
 * `{ ...current, champ: valeur }` —, ou `UNCHANGED`. Peut lever : rien n'est
 * écrit, et l'erreur sort telle quelle.
 */
export type ConfigMutation = (current: ConfigObject | null) => ConfigObject | typeof UNCHANGED;

export type NodalConfigFileCode =
  | 'CONFIG_LOCK_HELD'
  | 'CONFIG_LOCK_FAILED'
  | 'CONFIG_UNREADABLE'
  | 'CONFIG_WRITE_FAILED';

export class NodalConfigFileError extends Error {
  constructor(
    readonly code: NodalConfigFileCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'NodalConfigFileError';
  }
}

export interface UpdateNodalConfigOptions {
  /** Combien de temps attendre un verrou tenu par un autre écrivain. 5 s par défaut. */
  waitMs?: number;
  /** Couture des tests : appelée quand le fichier temporaire est prêt, avant le renommage. */
  beforeRename?: () => Promise<void> | void;
  /** Couture des tests : appelée chaque fois que le verrou est trouvé tenu par un autre. */
  onLockBusy?: () => void;
  /** Couture des tests : réserve un fichier à son propriétaire. */
  restrictToOwner?: (path: string) => void;
}

const LOCK_POLL_MS = 20;

/** Le verrou d'un fichier de configuration. */
export function configLockPath(path: string): string {
  return `${path}.lock`;
}

/**
 * Relit `path` sous son verrou, applique `mutate`, écrit le résultat par
 * renommage atomique. Rend ce que le fichier contient en sortant : l'objet
 * écrit, ou celui lu quand la mutation a répondu `UNCHANGED`.
 */
export async function updateNodalConfig(
  path: string,
  mutate: ConfigMutation,
  opts: UpdateNodalConfigOptions = {},
): Promise<ConfigObject | null> {
  const release = await takeConfigLock(path, opts.waitMs ?? 5_000, opts.onLockBusy);
  try {
    const current = readConfigObject(path);
    const next = mutate(current);
    if (next === UNCHANGED) return current;
    await writeWhole(path, next, opts);
    return next;
  } finally {
    release();
  }
}

/** Le contenu de `path` : `null` s'il n'existe pas ; erreur nommée s'il ne se lit pas. */
export function readConfigObject(path: string): ConfigObject | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new NodalConfigFileError(
      'CONFIG_UNREADABLE',
      `${path} cannot be read (${describe(err)}). Nothing was written.`,
      { cause: err },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new NodalConfigFileError(
      'CONFIG_UNREADABLE',
      `${path} is not valid JSON (${describe(err)}). Nothing was written: fix or remove it.`,
      { cause: err },
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new NodalConfigFileError(
      'CONFIG_UNREADABLE',
      `${path} does not hold a JSON object. Nothing was written: fix or remove it.`,
    );
  }
  return parsed as ConfigObject;
}

/**
 * Réserve un fichier à son seul propriétaire : mode 0600, et sous Windows, où
 * ce mode est sans effet, une ACL qui ne donne l'accès qu'à l'utilisateur
 * courant (`icacls /inheritance:r /grant:r <user>:F`). Lève quand ce n'est pas
 * possible : l'appelant n'écrit pas un fichier de secrets lisible par d'autres.
 */
export function restrictFileToOwner(path: string): void {
  chmodSync(path, 0o600);
  if (process.platform !== 'win32') return;
  const user = process.env['USERNAME'];
  if (!user) throw new Error('USERNAME is not set: the owner cannot be named to icacls');
  execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:F`], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function takeConfigLock(
  path: string,
  waitMs: number,
  onBusy?: () => void,
): Promise<() => void> {
  const lock = configLockPath(path);
  const me = {
    pid: process.pid,
    nonce: randomBytes(16).toString('hex'),
    since: new Date().toISOString(),
  };
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await createFileExclusive(lock, JSON.stringify(me));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new NodalConfigFileError(
          'CONFIG_LOCK_FAILED',
          `${lock} could not be created (${describe(err)}). Nothing was written.`,
          { cause: err },
        );
      }
    }
    if (Date.now() >= deadline) throw heldError(lock, waitMs);
    onBusy?.();
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      const holder = JSON.parse(readFileSync(lock, 'utf-8')) as { nonce?: unknown };
      if (holder.nonce === me.nonce) unlinkSync(lock);
    } catch (err) {
      // Never thrown: it also runs at exit. Said, with what follows from it.
      process.stderr.write(
        `CONFIG_LOCK_NOT_RELEASED ${lock}: ${describe(err)} ` +
          '(the next writer of config.json stops on it and names it)\n',
      );
    }
  };
  process.on('exit', release);
  return release;
}

function heldError(lock: string, waitMs: number): NodalConfigFileError {
  let who = 'a writer that left no readable name';
  let advice = 'If no nodal-agents command or dashboard is writing the settings, delete that file.';
  try {
    const holder = JSON.parse(readFileSync(lock, 'utf-8')) as { pid?: unknown; since?: unknown };
    if (typeof holder.pid === 'number') {
      who = `pid ${holder.pid}${typeof holder.since === 'string' ? `, since ${holder.since}` : ''}`;
      if (!pidRuns(holder.pid)) {
        advice = `That process is no longer running: delete ${lock}, then try again.`;
      }
    }
  } catch {
    /* who stays unnamed: the file is said, and the advice holds */
  }
  return new NodalConfigFileError(
    'CONFIG_LOCK_HELD',
    `${lock} has been held by ${who} for more than ${Math.round(waitMs / 1000)} s. ` +
      `Nothing was written. ${advice}`,
  );
}

/** False only when the OS says no process has this pid. */
function pidRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function writeWhole(
  path: string,
  next: ConfigObject,
  opts: UpdateNodalConfigOptions,
): Promise<void> {
  const staged = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const fd = openSync(staged, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(next, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    (opts.restrictToOwner ?? restrictFileToOwner)(staged);
    await opts.beforeRename?.();
    renameSync(staged, path);
  } catch (err) {
    rmSync(staged, { force: true });
    if (err instanceof NodalConfigFileError) throw err;
    throw new NodalConfigFileError(
      'CONFIG_WRITE_FAILED',
      `${path} could not be written (${describe(err)}). It was left as it was.`,
      { cause: err },
    );
  }
}

function describe(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  if (e?.code !== undefined) return `${e.code}: ${e.message}`;
  return err instanceof Error ? err.message : String(err);
}
