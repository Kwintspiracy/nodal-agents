// private-folder.ts — un dossier privé au compte qui fait tourner Nodal : ce que
// Nodal exige du dossier d'un fichier qui porte un secret (config.json,
// secrets.key, leurs copies), et ce qu'il fait de son propre dossier quand il
// l'ouvre.
//
// CE QUE « PRIVÉ » VEUT DIRE, une seule définition :
//
//   - POSIX : le dossier appartient à l'utilisateur qui fait tourner Nodal et
//     n'a aucun droit pour le groupe ni les autres (0700) ; un fichier porteur
//     de secret lui appartient aussi et n'a aucun droit pour eux (0600).
//   - Windows : aucune entrée n'AUTORISE un autre compte que le compte de
//     Nodal, SYSTEM et le groupe Administrateurs (ADMITTED_WINDOWS_PRINCIPALS,
//     la convention d'OpenSSH pour les clés privées) ; le propriétaire est l'un
//     des trois ; le dossier transmet au compte le contrôle total, aux fichiers
//     et aux sous-dossiers. C'est ce qu'un dossier du profil reçoit par
//     héritage : une installation par défaut est privée sans qu'aucun droit
//     soit écrit. Une entrée de REFUS n'ouvre rien et ne compte pas.
//
// CE QUE LE CONTRÔLE COUVRE : qui peut lire, changer ou lister CE dossier, et
// les fichiers porteurs de secret qu'on lui nomme. Ce qu'il ne couvre pas : les
// dossiers au-dessus. Un dossier Nodal posé sous un dossier qu'un autre compte
// peut modifier peut être renommé et remplacé par ce compte entre le contrôle
// et l'écriture. Le dossier par défaut (`~/.nodalai`) est sous le profil de
// l'utilisateur, que seuls lui, SYSTEM et Administrateurs peuvent modifier.
//
// POURQUOI LES FICHIERS AUSSI, sous Windows : le droit de traverser un dossier
// n'y est pas vérifié par défaut (« Bypass traverse checking », accordé à
// tous). Un fichier qui porte sa propre liste plus large s'ouvre par son
// chemin complet, quel que soit le dossier (mesuré). Un fichier CRÉÉ dans un
// dossier privé en hérite ; un fichier déjà là doit donc être lu lui aussi.
//
// ÉCRIRE LES DROITS, seulement quand il le faut, et jamais sur ce qui n'est pas
// à ce compte : on lit d'abord (propriétaire et listes), on refuse un dossier ou
// un fichier d'un autre compte sans rien y changer, puis on écrit les listes
// voulues (Windows : la liste exacte du dossier posée d'un coup par icacls.exe,
// pas retirée puis remise, puis chaque fichier secret rendu à ce qu'il hérite ;
// POSIX : un chmod par chemin). Ce qui a changé est rendu, avec ce qu'il y
// avait ; un refus venu après le début de l'écriture dit ce qui était en train
// de changer, et un refus venu après une écriture réussie dit ce qui a changé
// (`withChanges`) : tout droit changé est dit, sur tout chemin.
//
// LES OUTILS, sous Windows : le compte par whoami.exe, les listes par Get-Acl
// (Windows PowerShell 5.1), l'écriture par icacls.exe, tous par leur chemin
// complet (windows-system-tools.ts). Aucun appel de méthode .NET : une machine
// gérée peut imposer à PowerShell le mode de langage contraint, qui les refuse
// (mesuré sur CI Windows, #1217) ; ces trois outils y répondent pareil.
//
// Coût sous Windows (mesuré) : une lecture, un PowerShell, ~0,2 s chaud, jusqu'à
// 0,8 s froid ; une écriture, deux icacls.exe pour le dossier (le dossier de
// travail où s'écrit la liste, rendu privé, puis la liste) et un par fichier
// secret, une lecture de plus (ce dossier de travail), une passe sur tout ce
// que le dossier contient (1,0 à 1,1 s pour 20 000 fichiers sur CI Windows),
// puis la lecture d'après. Un dossier est lu UNE fois par processus (`knownPrivate`, plus bas) :
// un démarrage le lit trois fois, une par processus qui l'ouvre (`up`, le
// runner, le tableau de bord).
//
// Une borne par phase (`SYSTEM_TOOL_TIMEOUT_MS`), la lecture, puis l'écriture
// avec sa relecture ; la dépasser est une erreur à part
// (`PRIVATE_FOLDER_TOOL_TIMEOUT`), jamais une absence de réponse prise pour un
// oui. Une ouverture entière dure donc au plus deux bornes (la passe sur les
// dossiers de travail laissés ne lance aucun outil). Un outil qui échoue
// est une autre erreur (`PRIVATE_FOLDER_TOOL_FAILED`) : Nodal n'a pas pu lire
// ou poser les droits, ce qui ne dit rien du dossier.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, win32 } from 'node:path';
import { windowsPowerShellArgs, windowsPowerShellPath } from './windows-powershell';
import { systemToolPath } from './windows-system-tools';

/**
 * How long a system tool may run before its call is abandoned, in ms: one
 * bound, for reading and for writing. It exists only so that a start never
 * waits forever; a start past it is refused (`PRIVATE_FOLDER_TOOL_TIMEOUT`).
 *
 * Deduced from measurements (#1217): one reading takes about 0.2 s on a
 * developer machine at rest (10 runs: 194 to 235 ms); an opening of a new
 * folder (read, write, read again) took 0.6 to 4.1 s on loaded CI Windows
 * runners, and once more than the 20 s this bound was before, which refused
 * a start that nothing else stopped. 120 s is about thirty times the slowest
 * normal opening measured.
 */
export const SYSTEM_TOOL_TIMEOUT_MS = 120_000;

let toolTimeoutMs = SYSTEM_TOOL_TIMEOUT_MS;

/** Test-only: a shorter bound, to see a tool that does not answer in time. */
export function _setSystemToolTimeoutForTests(ms: number | null): void {
  toolTimeoutMs = ms ?? SYSTEM_TOOL_TIMEOUT_MS;
}

/**
 * Why a folder is refused: it is not private (the folder's fault: another
 * owner, another account let in, a disk that keeps no per-user permissions),
 * or Nodal could not read or set its permissions (a tool past its bound, a
 * tool that failed), which says nothing of the folder, or the working folder
 * Nodal uses to set them is not one it can use (`workFolderFault`), which
 * says that another account can write in the folder, not that the folder
 * must move.
 */
export type PrivateFolderErrorCode =
  | 'PRIVATE_FOLDER_NOT_PRIVATE'
  | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
  | 'PRIVATE_FOLDER_TOOL_FAILED'
  | 'PRIVATE_FOLDER_WORK_FOLDER_REFUSED';

/** Whether a tool that failed or ran past its bound was reading the permissions, or setting them. */
export type PrivateFolderPhase = 'checking' | 'setting';

/** A folder that is not, or could not be made, private to the account running Nodal. */
export class PrivateFolderError extends Error {
  readonly code: PrivateFolderErrorCode;
  readonly folder: string;
  /** What is wrong, in a clause: "its owner is S-1-…, another account, …". */
  readonly reason: string;
  readonly phase: PrivateFolderPhase;
  constructor(
    code: PrivateFolderErrorCode,
    folder: string,
    reason: string,
    phase: PrivateFolderPhase = 'checking',
  ) {
    super(
      code === 'PRIVATE_FOLDER_NOT_PRIVATE'
        ? `The folder ${folder} is not private to the account running Nodal: ${reason}.`
        : code === 'PRIVATE_FOLDER_WORK_FOLDER_REFUSED'
          ? `The folder ${folder} holds a working folder Nodal cannot use: ${reason}.`
          : phase === 'setting'
            ? `Could not finish making the folder ${folder} private to the account running Nodal: ${reason}.`
            : `Could not check that the folder ${folder} is private to the account running Nodal: ${reason}.`,
    );
    this.name = 'PrivateFolderError';
    this.code = code;
    this.folder = folder;
    this.reason = reason;
    this.phase = phase;
  }
}

/** Where a folder that takes secrets can be, and what to do when it is not there. */
export const PRIVATE_FOLDER_ADVICE =
  'The Nodal folder must belong to the account running Nodal, on a disk that keeps per-user ' +
  'permissions (NTFS on Windows; ext4, APFS and the like elsewhere). FAT and exFAT drives, ' +
  'network shares that do not keep permissions, and a Windows drive seen from WSL (/mnt/c) ' +
  'without the `metadata` mount option cannot hold it. Move the folder to such a place and ' +
  'point NODALAI_HOME at it; under WSL, keep it in the Linux file system (the default, ' +
  '~/.nodalai).';

/** A permission Nodal changed, and what it was before: said once, by whoever opened the folder. */
export interface PrivacyChange {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** The change in one line, for a log or a terminal. */
export function describePrivacyChange(change: PrivacyChange): string {
  if (change.after === 'removed') return `Nodal removed ${change.path}: ${change.before}.`;
  return (
    `Nodal made ${change.path} private to the account running it. ` +
    `Its permissions were: ${change.before}. They are now: ${change.after}.`
  );
}

const HOST_IS_WINDOWS = process.platform === 'win32';

/** The bound of a phase, in words. */
function boundText(): string {
  return toolTimeoutMs >= 1000 ? `${toolTimeoutMs / 1000} s` : `${toolTimeoutMs} ms`;
}

/**
 * Run a system tool before `deadline` (the end of its phase's bound). A run
 * past it is `PRIVATE_FOLDER_TOOL_TIMEOUT`; a tool that fails (does not start,
 * exits with an error) is `PRIVATE_FOLDER_TOOL_FAILED`, with what it said,
 * quoted as data.
 */
function runTool(
  folder: string,
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  doing: string,
  deadline: number,
): string {
  const tool = win32.basename(file);
  const timeout = deadline - Date.now();
  const late = new PrivateFolderError(
    'PRIVATE_FOLDER_TOOL_TIMEOUT',
    folder,
    `${tool} did not answer within ${boundText()} while ${doing}`,
  );
  if (timeout <= 0) throw late;
  try {
    return execFileSync(file, args, {
      encoding: 'utf-8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      env,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw late;
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      folder,
      `${tool} failed while ${doing}: ${toolOutput(err)}`,
    );
  }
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
 * Who may have access to a private folder besides the account itself, in
 * either form SDDL writes them:
 *
 *   - SYSTEM (S-1-5-18) and the Administrators group (S-1-5-32-544): the
 *     convention OpenSSH applies to private keys on Windows, and what a folder
 *     of the user's profile inherits. Leaving them out would add no security
 *     (an administrator can take ownership of any file) and can hinder backups
 *     and antivirus software.
 *   - CREATOR OWNER (S-1-3-0) and OWNER RIGHTS (S-1-3-4): they stand for whoever
 *     creates, or owns, what the entry applies to. Only an account already let
 *     in can create there, and the owner is checked on its own.
 *
 * Any other account, a group of ordinary users included (Users, Authenticated
 * Users, Everyone), makes the folder not private. The same principals may OWN
 * it: an elevated administrator's folders are owned by Administrators
 * (measured on CI Windows: `O:BA`).
 */
const ADMITTED_WINDOWS_PRINCIPALS = [
  'S-1-5-18',
  'SY',
  'S-1-5-32-544',
  'BA',
  'S-1-3-0',
  'CO',
  'S-1-3-4',
  'OW',
];

/** Who may OWN a private folder or file: the account, SYSTEM, Administrators. */
const ADMITTED_WINDOWS_OWNERS = ['S-1-5-18', 'SY', 'S-1-5-32-544', 'BA'];

function admitted(principal: string, sid: string): boolean {
  return sddlNamesOf(sid).includes(principal) || ADMITTED_WINDOWS_PRINCIPALS.includes(principal);
}

/** The access list Nodal sets on a folder it makes private: three entries, handed down. */
function privateFolderSddl(sid: string): string {
  return `D:PAI(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
}

/** The access list part of `sddl`, as it is read (`D:…`), for a message. */
function daclText(sddl: string): string {
  return /D:[A-Z_]*(?:\([^)]*\))*/.exec(sddl)?.[0] ?? sddl;
}

/** What is wrong with the OWNER in `sddl`, or null: the account, SYSTEM or Administrators. */
function ownerFault(sddl: string, sid: string): string | null {
  const owner = /^O:([^:]+?)(?=[GDS]:|$)/.exec(sddl)?.[1];
  if (owner === undefined) return `its owner could not be read (${sddl || 'nothing read'})`;
  if (!sddlNamesOf(sid).includes(owner) && !ADMITTED_WINDOWS_OWNERS.includes(owner)) {
    return `its owner is ${owner}, another account, which could change who may open it`;
  }
  return null;
}

/** The entries of the access list in `sddl`, split into their six fields. */
function daclEntries(sddl: string): string[][] | null {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  if (!dacl || /D:NO_ACCESS_CONTROL/.test(sddl)) return null;
  return [...(dacl[2] ?? '').matchAll(/\(([^)]*)\)/g)].map((m) => (m[1] ?? '').split(';'));
}

/** The principals an entry of `entries` ALLOWS that are not admitted. */
function othersLetIn(entries: readonly string[][], sid: string): string[] {
  const others = entries
    .filter(([type, , , , , who]) => /^(A|OA|XA|ZA)$/.test(type ?? '') && !admitted(who ?? '', sid))
    .map((e) => e[5] ?? '?');
  return [...new Set(others)];
}

/**
 * What is wrong with the ACCESS LIST in `sddl` for a private folder of the
 * account `sid`, or null: no entry allows anyone but the admitted principals,
 * and the account has full control handed down to files and subfolders, so
 * what Nodal creates inside inherits these entries rather than a default list.
 * Set on the folder or inherited from its parent: the list as it applies now
 * is what counts.
 */
function folderDaclFault(sddl: string, sid: string): string | null {
  const entries = daclEntries(sddl);
  if (entries === null) {
    return `it has no access list, so every account may open it (${sddl}): the disk does not keep per-user permissions`;
  }
  const others = othersLetIn(entries, sid);
  if (others.length > 0) {
    return `its access list lets other accounts in (${others.join(', ')}: ${daclText(sddl)})`;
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
    return `its access list does not hand the account full control down to what it holds (${daclText(sddl)})`;
  }
  return null;
}

/** What is wrong with the access list of a FILE: no entry allows anyone but the admitted. */
function fileDaclFault(sddl: string, sid: string): string | null {
  const entries = daclEntries(sddl);
  if (entries === null) return `it has no access list, so every account may open it (${sddl})`;
  const others = othersLetIn(entries, sid);
  if (others.length > 0) {
    return `its access list lets other accounts in (${others.join(', ')}: ${daclText(sddl)})`;
  }
  return null;
}

/**
 * What is wrong with `sddl` (owner and access list, as Windows writes them) for
 * a private folder of the account `sid`, or null when nothing is.
 */
export function privateFolderFault(sddl: string, sid: string): string | null {
  return ownerFault(sddl, sid) ?? folderDaclFault(sddl, sid);
}

/** The same for a file that carries a secret: owner, and nobody else let in. */
export function privateFileFault(sddl: string, sid: string): string | null {
  return ownerFault(sddl, sid) ?? fileDaclFault(sddl, sid);
}

// ─── What is there, read in one go ───────────────────────────────────────────

/** What one path holds: Windows its SDDL, POSIX its owner and mode. */
export type Seen = { readonly sddl: string } | { readonly uid: number; readonly mode: number };

/** The folder and its present secret files, as read, with the account reading. */
export interface Reading {
  /** Windows: this account's SID; POSIX: its uid. */
  readonly me: string | number;
  readonly folder: Seen;
  /** The files named that are there; an absent one is not listed. */
  readonly files: ReadonlyMap<string, Seen>;
}

/**
 * The reader, one Windows PowerShell call: this account as whoami.exe prints
 * it (`"host\name","S-1-…"`), then one line per path in NODAL_PRIVATE_PATHS:
 * its SDDL, or `-` when nothing is there. Paths and the tool travel in the
 * environment: nothing in them is parsed as a command. No .NET method call:
 * the constrained language mode refuses them, and whoami.exe and Get-Acl
 * answer the same in both modes (measured, #1217).
 *
 * `$ErrorActionPreference = 'Stop'` is this reader's own: a cmdlet's
 * non-terminating error (a Get-Acl that cannot read) fails the whole read
 * instead of leaving a line out. whoami.exe is a program, not a cmdlet: its
 * exit code is checked.
 */
const READ_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$me = & $env:NODAL_WHOAMI /user /fo csv /nh; if ($LASTEXITCODE -ne 0) { throw ('whoami.exe exited with code ' + $LASTEXITCODE + ': ' + $me) }; $me",
  'foreach ($p in ($env:NODAL_PRIVATE_PATHS -split "`n")) { if (Test-Path -LiteralPath $p) { (Get-Acl -LiteralPath $p).Sddl } else { "-" } }',
].join('; ');

/** Turn the reader's lines into a Reading. */
function windowsReading(files: readonly string[], lines: readonly string[]): Reading {
  const [account, folder, ...rest] = lines;
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(account ?? '')?.[1];
  if (sid === undefined || folder === undefined || folder === '-') {
    throw new Error(`the permissions reader answered: ${lines.join(' | ') || 'nothing'}`);
  }
  const seen = new Map<string, Seen>();
  files.forEach((f, i) => {
    const line = rest[i];
    if (line !== undefined && line !== '-') seen.set(f, { sddl: line.trim() });
  });
  return { me: sid, folder: { sddl: folder.trim() }, files: seen };
}

function readWindows(dir: string, files: readonly string[], deadline: number): Reading {
  const out = runTool(
    dir,
    // The program, its arguments and the module path pinned first come from
    // windows-powershell.ts, like every PowerShell Nodal runs.
    windowsPowerShellPath(),
    windowsPowerShellArgs(READ_SCRIPT),
    {
      ...process.env,
      NODAL_WHOAMI: systemToolPath('whoami.exe'),
      NODAL_PRIVATE_PATHS: [dir, ...files].join('\n'),
    },
    'reading the permissions',
    deadline,
  );
  return windowsReading(files, out.trim().split(/\r?\n/));
}

function readPosix(dir: string, files: readonly string[]): Reading {
  const st = statSync(dir);
  const seen = new Map<string, Seen>();
  for (const f of files) {
    if (!existsSync(f)) continue;
    const fst = statSync(f);
    seen.set(f, { uid: fst.uid, mode: fst.mode & 0o777 });
  }
  return {
    me: process.getuid?.() ?? st.uid,
    folder: { uid: st.uid, mode: st.mode & 0o777 },
    files: seen,
  };
}

/**
 * Read `dir` and the files named, within one bound. What could not be read is
 * `PRIVATE_FOLDER_TOOL_FAILED` (or `_TOOL_TIMEOUT`): Nodal could not check,
 * which is never "not private", nor a yes.
 */
function read(dir: string, files: readonly string[], deadline: number): Reading {
  try {
    return HOST_IS_WINDOWS ? readWindows(dir, files, deadline) : readPosix(dir, files);
  } catch (err) {
    if (err instanceof PrivateFolderError) throw err;
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      dir,
      `its permissions could not be read: ${toolOutput(err)}`,
    );
  }
}

/** The end of a phase's bound, starting now. */
function boundFromNow(): number {
  return Date.now() + toolTimeoutMs;
}

// ─── What to do about it ─────────────────────────────────────────────────────

/** What one path needs: nothing, a refusal (not ours to change), or a change. */
type Need = { readonly refuse: string } | { readonly change: string } | null;

function needOf(seen: Seen, me: string | number, isFolder: boolean): Need {
  if ('sddl' in seen) {
    const sid = String(me);
    const owner = ownerFault(seen.sddl, sid);
    if (owner !== null) return { refuse: owner };
    const access = isFolder ? folderDaclFault(seen.sddl, sid) : fileDaclFault(seen.sddl, sid);
    return access === null ? null : { change: access };
  }
  if (seen.uid !== me) {
    return { refuse: `it belongs to user ${seen.uid}, not to the user running Nodal (${me})` };
  }
  if ((seen.mode & 0o077) !== 0) {
    return { change: `its mode ${seen.mode.toString(8)} lets other users in` };
  }
  return null;
}

/** How a path's permissions read, for the record of a change. */
function shown(seen: Seen): string {
  return 'sddl' in seen ? daclText(seen.sddl) : `mode ${seen.mode.toString(8)}`;
}

/** Name a file's fault with the file, a folder's alone. */
function within(dir: string, path: string, fault: string): string {
  return path === dir ? fault : `${path}: ${fault}`;
}

/**
 * Plan what to do for `reading`: the first thing that is not ours to change
 * (another owner) refuses the whole, before anything is written; otherwise the
 * paths whose permissions must be written, with why. Pure: read in, plan out.
 */
export function planPrivacy(
  dir: string,
  reading: Reading,
): { readonly refuse: string } | { readonly change: readonly string[]; readonly why: string } {
  const paths: [string, Seen, boolean][] = [
    [dir, reading.folder, true],
    ...[...reading.files].map(([p, s]): [string, Seen, boolean] => [p, s, false]),
  ];
  const change: string[] = [];
  const why: string[] = [];
  for (const [path, seen, isFolder] of paths) {
    const need = needOf(seen, reading.me, isFolder);
    if (need === null) continue;
    if ('refuse' in need) return { refuse: within(dir, path, need.refuse) };
    change.push(path);
    why.push(within(dir, path, need.change));
  }
  return { change, why: why.join('; ') };
}

/** The first fault of `reading`, or null: what `assertPrivateFolder` refuses. */
function faultOf(dir: string, reading: Reading): string | null {
  const plan = planPrivacy(dir, reading);
  return 'refuse' in plan ? plan.refuse : plan.change.length > 0 ? plan.why : null;
}

/**
 * Write the permissions of `change` (paths of `reading`), then read them again,
 * all before `deadline` (one bound for the phase).
 *
 * Windows, with icacls.exe: the folder's exact list set in one go (`/restore`
 * of a list file, the whole list, protection included, nothing removed then
 * added back: `setFolderList`), then each secret file set back to what it
 * inherits from the folder (`/reset`). Inside the folder's own call, Windows
 * passes the new list on to what the folder holds first and sets the folder's
 * own list last (measured on 20,000 files, for icacls and for .NET alike: a
 * call cut short leaves the folder's own list as it was), so a pass cut short
 * is seen as not private, and done again, at the next opening.
 *
 * POSIX: one `chmod` per path, the folder first.
 *
 * Several writes, then: a write that fails, or a call cut at its bound, may
 * leave some paths changed and others not. Nothing is undone: every write
 * narrows, none widens. Whether a later opening finishes the change depends
 * on why this one stopped (a tool cut at its bound may answer next time; a
 * disk that keeps no per-user permissions never will), so the refusal says
 * which paths were being changed and what they were (`unfinishedChange`),
 * and what to do comes with its code, not from here.
 */
function writeAndRead(
  dir: string,
  files: readonly string[],
  reading: Reading,
  change: readonly string[],
  deadline: number,
): Reading {
  if (HOST_IS_WINDOWS) {
    const icacls = systemToolPath('icacls.exe');
    if (change.includes(dir)) setFolderList(dir, String(reading.me), deadline);
    for (const file of change) {
      if (file === dir) continue;
      runTool(dir, icacls, [file, '/reset'], process.env, 'setting the permissions', deadline);
    }
    return readWindows(dir, files, deadline);
  }
  for (const p of change) chmodSync(p, p === dir ? 0o700 : 0o600);
  return readPosix(dir, files);
}

/**
 * The name every working folder starts with (`setFolderList`), followed by a
 * random suffix. Fixed, so that one left by a start cut short is found by the
 * next (`clearLeftoverWorkFolders`).
 */
export const WORK_FOLDER_PREFIX = '.nodal-acl-';

/**
 * Set `dir`'s list to exactly the private one: icacls.exe `/restore`, run on
 * the folder itself with the name `.`, reads the list from a file. The folder
 * itself, not its parent: it works the same for a folder at the root of a
 * drive, which has none (measured, #1217). The command-line form
 * (`/inheritance:r /grant:r`) does not give that list on a folder that already
 * has entries: it keeps the account's other entries and the deny entries, and
 * runs one pass over the folder's contents per change (measured); `/restore`
 * sets the exact list in one pass.
 *
 * WHERE THAT FILE IS WRITTEN: in a working folder created in `dir` itself, so
 * that nothing outside the folder being made private is relied on (a temporary
 * directory is not always private). It is made private first, by the command-
 * line form, which on a new folder gives exactly the private list (measured,
 * also under a parent that lets another account change it), with `/L`, which
 * makes icacls act on a link itself and not on its target (measured: without
 * it, a directory link's target is changed). Then, before anything is written
 * in it, it is checked to be a real folder, owned by the account, private and
 * empty (`workFolderFault`). Then the list file is created exclusively in it.
 *
 * Then it is removed, on every path, by `removeWorkFolder`: only if it still
 * has the form Nodal gives it, never anything else, never recursively. One
 * that something else changed is left as it is and named; a removal that fails
 * after a successful write is a refusal, said with its path. One left by a
 * start cut short is judged by a later start (`clearLeftoverWorkFolders`).
 *
 * A working folder that disappears while it is used (another start removed it,
 * see `clearLeftoverWorkFolders`) fails this write at the next step, whichever
 * it is: the call that makes it private does not find it
 * (`PRIVATE_FOLDER_TOOL_FAILED`); the check finds it no longer there, or the
 * list cannot be created in it (`PRIVATE_FOLDER_WORK_FOLDER_REFUSED`); the
 * call that sets the list does not find the list (`PRIVATE_FOLDER_TOOL_FAILED`).
 * No list is ever set from a file this start did not write.
 */
function setFolderList(dir: string, me: string, deadline: number): void {
  const icacls = systemToolPath('icacls.exe');
  const work = mkdtempSync(join(dir, WORK_FOLDER_PREFIX));
  let failure: unknown = null;
  let changed: string | null = null;
  try {
    runTool(
      dir,
      icacls,
      [
        work,
        '/L',
        '/inheritance:r',
        '/grant:r',
        `*${me}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
      ],
      process.env,
      'setting the permissions',
      deadline,
    );
    changed = workFolderFault(work, deadline);
    if (changed === null) {
      const list = join(work, WORK_LIST);
      try {
        writeFileSync(list, Buffer.from(`.\r\n${privateFolderSddl(me)}\r\n`, 'utf16le'), {
          flag: 'wx',
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') changed = 'is no longer there (the list could not be created in it)';
        else if (code === 'EEXIST') changed = `holds a ${WORK_LIST} this start did not write`;
        else {
          throw new PrivateFolderError(
            'PRIVATE_FOLDER_TOOL_FAILED',
            dir,
            `writing the list in the working folder ${work}: ${toolOutput(err)}`,
            'setting',
          );
        }
      }
      if (changed === null) {
        runTool(
          dir,
          icacls,
          [dir, '/restore', list],
          process.env,
          'setting the permissions',
          deadline,
        );
      }
    }
  } catch (err) {
    failure = err;
  }
  const removal = removeWorkFolder(work);
  if (failure !== null) {
    // A working folder left behind is said with the failure, never dropped.
    if (removal.outcome !== 'left' || !(failure instanceof PrivateFolderError)) throw failure;
    throw new PrivateFolderError(
      failure.code,
      failure.folder,
      `${failure.reason}. The working folder ${work} was left as it is (it ${removal.why}): ` +
        'remove it before starting again',
      failure.phase,
    );
  }
  if (changed !== null) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_WORK_FOLDER_REFUSED',
      dir,
      `the working folder ${work}, which Nodal created in it to set its permissions, ${changed}: ` +
        'something other than this start changed it while Nodal was setting the permissions. ' +
        'Nothing was written in it; ' +
        (removal.outcome === 'removed'
          ? 'it was removed'
          : removal.outcome === 'gone'
            ? 'it is no longer there'
            : `it was left as it is (it ${removal.why}): remove it before starting again`),
      'setting',
    );
  }
  if (removal.outcome === 'left') {
    // After a successful write, what is left is the list file, or its folder.
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      dir,
      `the working folder ${work}, where Nodal wrote the list it gave icacls.exe, ` +
        `could not be removed: it ${removal.why}`,
      'setting',
    );
  }
}

/** The one file Nodal writes in a working folder. */
const WORK_LIST = 'list.txt';

/** What `removeWorkFolder` did with a working folder. */
type WorkFolderRemoval =
  | { readonly outcome: 'removed' }
  | { readonly outcome: 'gone' }
  | { readonly outcome: 'left'; readonly why: string; readonly touched: boolean };

/**
 * Remove a working folder, only if it has the form Nodal gives one: a real
 * folder (not a link, not a junction) holding nothing, or only `list.txt` as
 * an ordinary file. Two calls that never recurse (`unlink` of the file, then
 * `rmdir`), so that nothing is ever removed through a link, and a folder that
 * gains anything between the check and the removal is not removed (`rmdir`
 * refuses a folder that is not empty). Anything else is left as it is, with
 * what it is (`why`), and `touched` says whether its list file was removed
 * before the folder could not be. One function for the working folder of this
 * start and for one a start left.
 *
 * The check and the removal are two steps: an account that can write in the
 * Nodal folder can change what is between them. That account can act on the
 * Nodal folder anyway until it is private (#1268).
 */
function removeWorkFolder(work: string): WorkFolderRemoval {
  const code = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? toolOutput(err);
  const left = (why: string, touched = false): WorkFolderRemoval => ({
    outcome: 'left',
    why,
    touched,
  });
  let inside: string[];
  try {
    const st = lstatSync(work, { throwIfNoEntry: false });
    if (st === undefined) return { outcome: 'gone' };
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return left('is not a real folder (a link or a junction)');
    }
    inside = readdirSync(work);
  } catch (err) {
    return left(`could not be read (${code(err)})`);
  }
  const other = inside.filter((n) => n !== WORK_LIST);
  if (other.length > 0) {
    return left(`holds what Nodal does not put in a working folder (${other.join(', ')})`);
  }
  let touched = false;
  if (inside.length > 0) {
    const list = join(work, WORK_LIST);
    const st = lstatSync(list, { throwIfNoEntry: false });
    if (st !== undefined && (st.isSymbolicLink() || !st.isFile())) {
      return left(
        `holds a ${WORK_LIST} that is not an ordinary file (a folder, a link or a junction)`,
      );
    }
    try {
      unlinkSync(list);
      touched = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return left(`could not be removed (its ${WORK_LIST}: ${code(err)})`);
      }
    }
  }
  try {
    rmdirSync(work);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { outcome: 'gone' };
    return left(`could not be removed (${code(err)})`, touched);
  }
  return { outcome: 'removed' };
}

/**
 * What is wrong with this start's working folder before anything is written in
 * it, or null: it must be a real folder (not a link, not a junction), owned by
 * the account, private, and empty. A reading that fails or runs past its bound
 * is thrown with the working folder named.
 */
function workFolderFault(work: string, deadline: number): string | null {
  const st = lstatSync(work, { throwIfNoEntry: false });
  if (st === undefined) return 'is no longer there';
  if (st.isSymbolicLink() || !st.isDirectory())
    return 'is not a real folder (a link or a junction)';
  let reading: Reading;
  try {
    reading = read(work, [], deadline);
  } catch (err) {
    if (!(err instanceof PrivateFolderError)) throw err;
    throw new PrivateFolderError(
      err.code,
      work,
      `reading the working folder ${work}: ${err.reason}`,
      err.phase,
    );
  }
  const fault = faultOf(work, reading);
  if (fault !== null) return `is not private to the account running Nodal (${fault})`;
  const inside = readdirSync(work);
  if (inside.length > 0) return `is not empty (it holds ${inside.join(', ')})`;
  return null;
}

/**
 * The working folders a start that did not finish left in `dir`.
 *
 * Only on Windows, the one system where Nodal creates them (`setFolderList`):
 * elsewhere a folder of that name is not Nodal's, and nothing is said of it.
 *
 * Only those older than the bound of a write (`SYSTEM_TOOL_TIMEOUT_MS`), by
 * their modification time (the last entry added to them or removed from
 * them). Two starts can open the folder at once (the check comes before the
 * start lock), and a younger one may be the other start's, not even private
 * yet: it is left as it is, not judged, and a later start judges it. An older
 * one is no longer used by any start whose process ran on: each step of a
 * write is bounded. A start whose process was suspended past that bound in the
 * middle of a write (a machine put to sleep) can still be using it; if it is
 * removed, that start fails at its next step, saying so (`setFolderList` says
 * which check catches it), and sets no list.
 *
 * What decides is what it holds, never its list of permissions (nothing is
 * read from it or written in it): one that has the form Nodal gives a working
 * folder is removed by `removeWorkFolder` and said; any other refuses the
 * opening, named, and is left as it is. No tool is run, so the pass has no
 * bound of its own.
 */
function clearLeftoverWorkFolders(dir: string): PrivacyChange[] {
  if (!HOST_IS_WINDOWS) return [];
  const removed: PrivacyChange[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(WORK_FOLDER_PREFIX));
  } catch (err) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      dir,
      `listing it for the working folders a start that did not finish left: ${toolOutput(err)}`,
    );
  }
  for (const name of names) {
    const work = join(dir, name);
    const st = lstatSync(work, { throwIfNoEntry: false });
    if (st === undefined || Date.now() - st.mtimeMs < toolTimeoutMs) continue;
    const removal = removeWorkFolder(work);
    if (removal.outcome === 'left') {
      throw new PrivateFolderError(
        'PRIVATE_FOLDER_WORK_FOLDER_REFUSED',
        dir,
        `${work}, named as Nodal names its working folders and older than the bound of a ` +
          `write, ${removal.why}. ` +
          (removal.touched
            ? `Its ${WORK_LIST} was removed, the folder left: remove it, then start again`
            : 'Nothing was changed in it: remove it, then start again'),
      );
    }
    if (removal.outcome === 'removed') {
      removed.push({ path: work, before: LEFTOVER, after: 'removed' });
    }
  }
  return removed;
}

/** What a removed working folder was, as `describePrivacyChange` says it. */
const LEFTOVER =
  'a folder named as Nodal names its working folders, holding nothing or only the list file ' +
  'Nodal writes in one, and older than the bound of a write';

/**
 * A refusal that comes after Nodal changed permissions carries what it
 * changed: every change is said, on every path, a refusal included.
 */
function withChanges(err: unknown, changes: readonly PrivacyChange[]): unknown {
  if (!(err instanceof PrivateFolderError) || changes.length === 0) return err;
  const said = changes.map((c) => describePrivacyChange(c).replace(/\.$/, '')).join('. ');
  return new PrivateFolderError(
    err.code,
    err.folder,
    `${err.reason}. Before that: ${said}`,
    err.phase,
  );
}

/**
 * Folders found or made private, owner included, by this process, with the
 * files read with them: a later opening of the Nodal folder, or a secret
 * write there, does not read them again. ONE reading per folder and process,
 * whoever asks (`up` opens its folder at its first step, then again through
 * every config write; each opening cost a PowerShell call on Windows).
 *
 * Kept for the life of the process, and only while the folder is the same
 * one: its identity on disk (device, file number, creation time) is compared, so a folder
 * removed and created again under the same path is read again. Permissions
 * widened on the same folder after the check are not seen until the next
 * start (the limit is named in the head of this file and in #1217's
 * description).
 *
 * Kept on `globalThis`, not in this module, like the checked master keys
 * (packages/secrets/src/index.ts): a bundler loads this module more than once
 * in one process (the dashboard's start hook and its server actions are built
 * apart; a reload during development evaluates it again), and what was read
 * belongs to the process. A module-level map read the folder again in each
 * copy (a dashboard config save, measured on #1217).
 */
interface KnownPrivate {
  readonly identity: string;
  readonly files: ReadonlySet<string>;
}
const knownPrivate: Map<string, KnownPrivate> = ((): Map<string, KnownPrivate> => {
  const slot = Symbol.for('nodal-agents.shared.known-private-folders');
  const g = globalThis as unknown as Record<symbol, Map<string, KnownPrivate> | undefined>;
  return (g[slot] ??= new Map<string, KnownPrivate>());
})();

/**
 * The folder's identity on disk, or null when nothing is there: its device,
 * its file number and its creation time. The number alone is not enough:
 * Linux hands a removed folder's number to the next one created (measured on
 * CI, ext4), so a folder created again under the same path had the same
 * number. A file system that keeps no creation time and reuses numbers would
 * still give two folders one identity.
 */
function identityOf(dir: string): string | null {
  const st = statSync(dir, { bigint: true, throwIfNoEntry: false });
  return st === undefined ? null : `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

/** Whether this process already found `dir` private, with all of `files`. */
function alreadyPrivate(dir: string, files: readonly string[]): boolean {
  const known = knownPrivate.get(dir);
  if (known === undefined || identityOf(dir) !== known.identity) return false;
  return files.every((f) => known.files.has(f));
}

function rememberPrivate(dir: string, files: readonly string[]): void {
  const identity = identityOf(dir);
  if (identity === null) return;
  const known = knownPrivate.get(dir);
  const kept = known !== undefined && known.identity === identity ? [...known.files] : [];
  knownPrivate.set(dir, { identity, files: new Set([...kept, ...files]) });
}

/**
 * Throw `PrivateFolderError` unless `dir`, and those of `files` that are
 * there, are private to the account running Nodal, owners included. Changes
 * nothing. The check a secret is written behind (state-files.ts), and the one
 * for a folder Nodal does not own (NODALAI_CONFIG_PATH).
 */
export function assertPrivateFolder(dir: string, files: readonly string[] = []): void {
  const key = resolve(dir);
  const named = files.map((f) => resolve(f));
  if (alreadyPrivate(key, named)) return;
  const fault = faultOf(key, read(key, named, boundFromNow()));
  if (fault !== null) throw new PrivateFolderError('PRIVATE_FOLDER_NOT_PRIVATE', dir, fault);
  rememberPrivate(key, named);
}

/**
 * Create `dir` if needed and make it, and those of `files` that are there,
 * private to the account running Nodal. Returns what was changed, with what
 * there was: empty when everything already was (the common case, read only).
 *
 * Reads first, owners and lists. Something that belongs to another account is
 * refused, and NOTHING is changed: Nodal does not take a folder away from an
 * account that may need it (a service, a container user). Otherwise the
 * permissions are written in one call (see `writeAndRead`) and read again.
 * Throws `PrivateFolderError` when it cannot be made private (another owner, a
 * disk that keeps no per-user permissions, a tool past its bound).
 */
export function makeFolderPrivate(dir: string, files: readonly string[] = []): PrivacyChange[] {
  const key = resolve(dir);
  const named = files.map((f) => resolve(f));
  mkdirSync(key, { recursive: true, mode: 0o700 });
  if (alreadyPrivate(key, named)) return [];
  const before = read(key, named, boundFromNow());
  const plan = planPrivacy(key, before);
  if ('refuse' in plan) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_NOT_PRIVATE',
      dir,
      `${plan.refuse}; nothing was changed`,
    );
  }
  if (plan.change.length === 0) {
    const removed = clearLeftoverWorkFolders(key);
    rememberPrivate(key, named);
    return removed;
  }
  // From here on, a refusal may come after some paths were changed: each one
  // says which paths were being changed, and what they were.
  const unfinished = unfinishedChange(key, before, plan.change);
  let after: Reading;
  try {
    after = writeAndRead(key, named, before, plan.change, boundFromNow());
  } catch (err) {
    // A tool past its bound, a tool that failed (icacls.exe, or chmod on
    // POSIX): Nodal could not set the permissions, which says nothing of the
    // folder. Only the reading after the write judges the folder.
    if (err instanceof PrivateFolderError) {
      throw new PrivateFolderError(err.code, dir, `${err.reason}. ${unfinished}`, 'setting');
    }
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      dir,
      `${plan.why}; setting its permissions failed: ${toolOutput(err)}. ${unfinished}`,
      'setting',
    );
  }
  const fault = faultOf(key, after);
  if (fault !== null) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_NOT_PRIVATE',
      dir,
      `${fault}, read again after Nodal set the permissions. ${unfinished}`,
      'setting',
    );
  }
  const changes = plan.change.map((path) => {
    const was = path === key ? before.folder : before.files.get(path);
    const now = path === key ? after.folder : after.files.get(path);
    return { path, before: was ? shown(was) : '?', after: now ? shown(now) : '?' };
  });
  let removed: PrivacyChange[];
  try {
    removed = clearLeftoverWorkFolders(key);
  } catch (err) {
    throw withChanges(err, changes);
  }
  rememberPrivate(key, named);
  return [...changes, ...removed];
}

/**
 * The one sentence a refusal that came after the writing began carries: the
 * paths Nodal was setting, what their permissions were, that some may already
 * be the new ones, and that nothing was undone. It promises nothing about the
 * next start: a tool cut at its bound may answer then, a disk that keeps no
 * per-user permissions refuses every start the same way. What to do is said by
 * whoever turns the code into a message (`NodalHomeNotPrivateError`,
 * state-files.ts), each for its own cause.
 */
function unfinishedChange(dir: string, before: Reading, change: readonly string[]): string {
  const list = change.map((path) => {
    const was = path === dir ? before.folder : before.files.get(path);
    return `${path} (they were: ${was ? shown(was) : 'not read'})`;
  });
  return (
    `Nodal was setting the permissions of ${list.join(', ')}; some of them may already be ` +
    'the new ones, and nothing was undone'
  );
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
