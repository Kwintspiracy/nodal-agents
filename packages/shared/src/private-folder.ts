// private-folder.ts — un dossier privé à son propriétaire : ce que Nodal exige
// du dossier d'un fichier qui porte un secret (config.json, secrets.key, leurs
// copies), et ce qu'il fait de son propre dossier à l'ouverture.
//
// « Privé » est une propriété du DOSSIER, pas de chaque fichier : un fichier
// créé dans un dossier privé l'est dès sa création, sans outil ni seconde
// écriture de droits.
//
//   - POSIX : le dossier en 0700, appartenant à l'utilisateur qui fait tourner
//     Nodal. Un fichier y est créé en 0600 (`open(O_CREAT|O_EXCL, 0600)`).
//   - Windows : aucun autre compte ordinaire n'a d'accès ; seuls le compte,
//     SYSTEM et le groupe Administrateurs en ont (ADMITTED_WINDOWS_PRINCIPALS,
//     la convention d'OpenSSH pour les clés privées), et le compte a le
//     contrôle total transmis aux fichiers et sous-dossiers. C'est ce qu'un
//     dossier du profil reçoit par héritage : une installation par défaut est
//     privée sans qu'aucun droit soit écrit. Quand il faut le rendre privé,
//     Nodal pose exactement ces trois entrées. Un fichier créé dedans en hérite.
//
// Coût sous Windows (mesuré) : lire la liste d'accès, `icacls /save`, ~15 ms ;
// lire le propriétaire, un PowerShell, 0,3 à 0,8 s, une fois par dossier et par
// processus, seulement avant d'y écrire un secret ; changer la liste, une
// passe sur tout ce que le dossier contient (2,5 s pour 20 000 fichiers),
// seulement quand elle n'est pas déjà privée.
//
// Chaque outil système (whoami, icacls, PowerShell) a une borne de temps
// (`SYSTEM_TOOL_TIMEOUT_MS`) ; la dépasser est une erreur à part
// (`PRIVATE_FOLDER_TOOL_TIMEOUT`), jamais une absence de réponse prise pour un oui.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';

/** How long a system tool may run before its call is abandoned, in ms. */
export const SYSTEM_TOOL_TIMEOUT_MS = 20_000;

let toolTimeoutMs = SYSTEM_TOOL_TIMEOUT_MS;

/** Test-only: a shorter bound, to see a tool that does not answer in time. */
export function _setSystemToolTimeoutForTests(ms: number | null): void {
  toolTimeoutMs = ms ?? SYSTEM_TOOL_TIMEOUT_MS;
}

export type PrivateFolderErrorCode = 'PRIVATE_FOLDER_NOT_PRIVATE' | 'PRIVATE_FOLDER_TOOL_TIMEOUT';

/** A folder that is not, or could not be made, private to its owner. */
export class PrivateFolderError extends Error {
  readonly code: PrivateFolderErrorCode;
  readonly folder: string;
  /** What is wrong, in a clause: "its owner is S-1-…, not the account running Nodal". */
  readonly reason: string;
  constructor(code: PrivateFolderErrorCode, folder: string, reason: string) {
    super(`The folder ${folder} is not private to the account running Nodal: ${reason}.`);
    this.name = 'PrivateFolderError';
    this.code = code;
    this.folder = folder;
    this.reason = reason;
  }
}

const HOST_IS_WINDOWS = process.platform === 'win32';

function systemTool(...parts: string[]): string {
  return win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', ...parts);
}

/** Run a system tool, bounded. A run past the bound is its own error. */
function runTool(
  folder: string,
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): string {
  try {
    return execFileSync(file, args, {
      encoding: 'utf-8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: toolTimeoutMs,
      ...(env ? { env } : {}),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      throw new PrivateFolderError(
        'PRIVATE_FOLDER_TOOL_TIMEOUT',
        folder,
        `${win32.basename(file)} did not answer within ${toolTimeoutMs} ms`,
      );
    }
    throw err;
  }
}

let currentUserSid: string | null = null;

/** The SID of the account this process runs as (Windows), asked once. */
export function windowsUserSid(folder: string): string {
  if (currentUserSid !== null) return currentUserSid;
  const out = runTool(folder, systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim())?.[1];
  if (sid === undefined) throw new Error(`whoami did not give this account's SID (${out.trim()})`);
  currentUserSid = sid;
  return sid;
}

/**
 * The names SDDL can give the account `sid`: the SID itself and, for the
 * well-known accounts a process can run as, the alias SDDL writes instead
 * ("SID strings", Microsoft's SDDL reference): LocalSystem, LocalService,
 * NetworkService, and a machine's built-in Administrator (RID 500) or Guest
 * (RID 501).
 */
function sddlNamesOf(sid: string): string[] {
  const names = [sid];
  const wellKnown: Record<string, string> = {
    'S-1-5-18': 'SY',
    'S-1-5-19': 'LS',
    'S-1-5-20': 'NS',
  };
  const alias = wellKnown[sid];
  if (alias !== undefined) names.push(alias);
  if (/^S-1-5-21-\d+-\d+-\d+-500$/.test(sid)) names.push('LA');
  if (/^S-1-5-21-\d+-\d+-\d+-501$/.test(sid)) names.push('LG');
  return names;
}

/**
 * Who may have access to a private folder besides the account itself: SYSTEM
 * (S-1-5-18) and the Administrators group (S-1-5-32-544), in either form SDDL
 * writes them. The convention OpenSSH applies to private keys on Windows, and
 * what a folder of the user's profile inherits: a default install is private
 * with no permission written. Leaving them out would add no security (an
 * administrator can take ownership of any file) and can hinder backups and
 * antivirus software. Any other account, a group of ordinary users included
 * (Users, Authenticated Users, Everyone), makes the folder not private.
 *
 * The same principals may OWN it: an elevated administrator's folders are
 * owned by Administrators (measured on CI Windows: `O:BA`).
 */
const ADMITTED_WINDOWS_PRINCIPALS = ['S-1-5-18', 'SY', 'S-1-5-32-544', 'BA'];

/** The SIDs `makeFolderPrivate` grants, the account's added at the call. */
const GRANTED_WINDOWS_SIDS = ['S-1-5-18', 'S-1-5-32-544'];

function admitted(principal: string, sid: string): boolean {
  return sddlNamesOf(sid).includes(principal) || ADMITTED_WINDOWS_PRINCIPALS.includes(principal);
}

/**
 * What is wrong with the OWNER in `sddl` for a private folder of the account
 * `sid`, or null: the account, SYSTEM or Administrators.
 */
function ownerFault(sddl: string, sid: string): string | null {
  const owner = /^O:([^:]+?)(?=[GDS]:|$)/.exec(sddl)?.[1];
  if (owner === undefined) return `its owner could not be read (${sddl || 'nothing read'})`;
  if (!admitted(owner, sid)) {
    return `its owner is ${owner}, another account, which could change who may open it`;
  }
  return null;
}

/**
 * What is wrong with the ACCESS LIST in `sddl` for a private folder of the
 * account `sid`, or null: no entry ALLOWS anyone but the account, SYSTEM and
 * Administrators (a DENY entry gives nothing and is ignored), and the account
 * has full control handed down to files and subfolders, so what Nodal creates
 * inside inherits these entries rather than a default list. Set on the folder
 * or inherited from its parent (a folder of the user's profile): the list as
 * it applies now is what counts.
 */
function daclFault(sddl: string, sid: string): string | null {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  if (!dacl) return `it has no access list (${sddl}): the disk does not keep per-user permissions`;
  const listed = `D:${dacl[1] ?? ''}${dacl[2] ?? ''}`;
  const entries = [...(dacl[2] ?? '').matchAll(/\(([^)]*)\)/g)].map((m) => (m[1] ?? '').split(';'));
  const others = entries
    .filter(([type, , , , , who]) => /^(A|OA|XA|ZA)$/.test(type ?? '') && !admitted(who ?? '', sid))
    .map((e) => e[5] ?? '?');
  if (others.length > 0) {
    return `its access list lets other accounts in (${[...new Set(others)].join(', ')}: ${listed})`;
  }
  const handedDown = entries.some(
    ([type, flags, rights, , , who]) =>
      type === 'A' &&
      /OI/.test(flags ?? '') &&
      /CI/.test(flags ?? '') &&
      !/IO/.test(flags ?? '') &&
      /^(FA|0x1f01ff)$/.test(rights ?? '') &&
      sddlNamesOf(sid).includes(who ?? ''),
  );
  if (!handedDown) {
    return `its access list does not hand the account full control down to what it holds (${listed})`;
  }
  return null;
}

/**
 * What is wrong with `sddl` (owner and access list, as Windows writes them) for
 * a private folder of the account `sid`, or null when nothing is.
 */
export function privateFolderFault(sddl: string, sid: string): string | null {
  return ownerFault(sddl, sid) ?? daclFault(sddl, sid);
}

/** Owner and access list of `dir`, in SDDL. Costs a PowerShell start (~0.3 to 0.8 s). */
function windowsFolderSddl(dir: string): string {
  // Get-Acl reads the owner, which `icacls /save` does not write. The path is
  // passed in the environment: nothing in it is parsed as a command.
  const out = runTool(
    dir,
    systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-Acl -LiteralPath $env:NODAL_PRIVATE_FOLDER).Sddl',
    ],
    { ...process.env, NODAL_PRIVATE_FOLDER: dir },
  );
  return out.trim();
}

/** The access list of `dir` alone, in SDDL (`D:…`). `icacls /save`: ~15 ms. */
function windowsFolderDacl(dir: string): string {
  const scratch = mkdtempSync(join(tmpdir(), 'nodal-acl-'));
  try {
    const saved = join(scratch, 'acl');
    runTool(dir, systemTool('icacls.exe'), [dir, '/save', saved]);
    // UTF-16: the folder's name on one line, its access list on the next.
    return (readFileSync(saved, 'utf16le').split(/\r?\n/)[1] ?? '').trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Read what Windows keeps for `dir`, or say why it could not be read. */
function readWindows(dir: string, read: (dir: string) => string): string | { fault: string } {
  try {
    return read(dir);
  } catch (err) {
    if (err instanceof PrivateFolderError) throw err;
    return {
      fault: `its permissions could not be read (${err instanceof Error ? err.message.trim() : String(err)})`,
    };
  }
}

/**
 * What is wrong with `dir` as a private folder, or null. Reads, changes
 * nothing. `withOwner` false reads the access list alone (Windows), which is
 * what making a folder private can change; the owner it cannot.
 */
function folderFault(dir: string, withOwner: boolean): string | null {
  if (HOST_IS_WINDOWS) {
    const sddl = readWindows(dir, withOwner ? windowsFolderSddl : windowsFolderDacl);
    if (typeof sddl !== 'string') return sddl.fault;
    const sid = windowsUserSid(dir);
    return withOwner ? privateFolderFault(sddl, sid) : daclFault(sddl, sid);
  }
  const st = statSync(dir);
  if ((st.mode & 0o077) !== 0) {
    return `the file system keeps mode ${(st.mode & 0o777).toString(8)}: it does not apply per-user permissions`;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    return `it belongs to user ${st.uid}, not to the user running Nodal (${uid})`;
  }
  return null;
}

/**
 * Folders found private, owner included, by this process. Reading the owner
 * costs a PowerShell start on Windows: once per folder and per process.
 */
const knownPrivate = new Set<string>();

/**
 * Throw `PrivateFolderError` unless `dir` is private to the account running
 * Nodal, its owner included. Changes nothing. The check a secret is written
 * behind (state-files.ts).
 */
export function assertPrivateFolder(dir: string): void {
  const key = resolve(dir);
  if (knownPrivate.has(key)) return;
  const fault = folderFault(dir, true);
  if (fault !== null) throw new PrivateFolderError('PRIVATE_FOLDER_NOT_PRIVATE', dir, fault);
  knownPrivate.add(key);
}

/**
 * Create `dir` if needed and make its access list private to the account
 * running Nodal. A folder whose list already is is left as it is: the reading
 * costs ~15 ms on Windows, where changing the list costs a pass over all it
 * holds (measured: 2.5 s for 20,000 files). Throws `PrivateFolderError` when
 * it cannot be made private (a disk that keeps no per-user permissions).
 *
 * The OWNER is not changed here (only an administrator can), nor read: a
 * folder this process creates is owned by it, or by Administrators when it
 * runs elevated (measured); an existing one is checked, owner included, when
 * a secret is about to be written in it (`assertPrivateFolder`).
 *
 * Windows: `/inheritance:r` drops what the folder inherits and `/grant:r`
 * leaves three entries, the account, SYSTEM and Administrators
 * (ADMITTED_WINDOWS_PRINCIPALS), `(OI)(CI)` handing them down to every file
 * and subfolder, the ones already there included. Entries someone SET on the
 * folder survive that; `/reset` drops them first, which costs a second pass,
 * paid only then.
 */
export function makeFolderPrivate(dir: string): void {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  if (knownPrivate.has(resolve(dir))) return;
  if (folderFault(dir, false) === null) return;
  let toolSaid = '';
  if (HOST_IS_WINDOWS) {
    try {
      const grant = [
        dir,
        '/inheritance:r',
        '/grant:r',
        ...[windowsUserSid(dir), ...GRANTED_WINDOWS_SIDS].map((who) => `*${who}:(OI)(CI)F`),
      ];
      runTool(dir, systemTool('icacls.exe'), grant);
      if (folderFault(dir, false) !== null) {
        runTool(dir, systemTool('icacls.exe'), [dir, '/reset']);
        runTool(dir, systemTool('icacls.exe'), grant);
      }
    } catch (err) {
      if (err instanceof PrivateFolderError) throw err;
      toolSaid = toolOutput(err);
    }
  } else {
    try {
      chmodSync(dir, 0o700);
    } catch (err) {
      toolSaid = err instanceof Error ? err.message : String(err);
    }
  }
  // What is left is said by the check; what the tool said, with it.
  const fault = folderFault(dir, false);
  if (fault !== null) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_NOT_PRIVATE',
      dir,
      toolSaid ? `${fault} (making it private failed: ${toolSaid})` : fault,
    );
  }
  // Created by this process: its owner is this account or Administrators.
  if (created) knownPrivate.add(resolve(dir));
}

/** What a failed tool wrote, in one line. */
function toolOutput(err: unknown): string {
  const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const text = [e.stderr, e.stdout, e.message]
    .map((v) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf-8') : ''))
    .find((v) => v.trim() !== '');
  return (text ?? 'no output').replace(/\s+/g, ' ').trim();
}

/** Test-only: forget the folders found private. */
export function _forgetPrivateFoldersForTests(): void {
  knownPrivate.clear();
}
