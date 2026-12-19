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
// ÉCRIRE LES DROITS, seulement quand il le faut, et sans jamais défaire ce que
// quelqu'un a posé : on lit d'abord (propriétaire et listes), on refuse sans
// rien y changer un dossier ou un fichier d'un autre compte, et un dossier dont
// une entrée POSÉE SUR LUI (pas héritée) ouvre à un autre compte. Sinon, sous
// Windows, Nodal pose ses trois entrées sur le dossier puis cesse d'hériter
// (`folderNeed`), et rend chaque fichier secret à ce qu'il hérite ; sous POSIX,
// un chmod par chemin. La différence est voulue : un fichier secret est une
// donnée de Nodal, dans un dossier déjà privé, et `/reset` en retire les
// entrées posées sur lui ; le dossier est un lieu que la personne a pu choisir
// ou partager, et Nodal n'y défait rien. Ce qui a changé est rendu, avec ce qu'il y avait ; un
// refus venu après le début de l'écriture dit ce qui était en train de changer.
//
// LE CHEMIN est résolu UNE fois (liens et jonctions), et ce même chemin va au
// lecteur et à l'écriture : Get-Acl et icacls.exe, sur une jonction, lisent et
// changent la jonction elle-même, pas le dossier où vont les fichiers (mesuré
// sur CI Windows, #1217).
//
// LES OUTILS, sous Windows : le compte par whoami.exe, les listes par Get-Acl
// (Windows PowerShell 5.1), l'écriture par icacls.exe en ligne de commande,
// tous par leur chemin complet (windows-system-tools.ts). Aucun appel de
// méthode .NET : une machine gérée peut imposer à PowerShell le mode de langage
// contraint, qui les refuse (mesuré sur CI Windows, #1217) ; ces trois outils y
// répondent pareil. Aucune forme qui demande un privilège qu'un compte
// ordinaire n'a pas (`/restore` en demande un : mesuré, refusé sans élévation).
//
// Coût sous Windows (mesuré) : une lecture, un PowerShell, ~0,2 s chaud, jusqu'à
// 0,8 s froid ; une écriture, au plus deux icacls.exe pour le dossier, chacun
// une passe sur tout ce qu'il contient (1,4 à 2,2 s pour 20 000 fichiers sous
// un compte ordinaire sur CI Windows), un par fichier secret, puis la lecture
// d'après. Un dossier est lu UNE fois par processus (`knownPrivate`, plus bas) :
// un démarrage le lit trois fois, une par processus qui l'ouvre (`up`, le
// runner, le tableau de bord).
//
// Une borne par phase (`SYSTEM_TOOL_TIMEOUT_MS`), la lecture, puis l'écriture
// avec sa relecture ; la dépasser est une erreur à part
// (`PRIVATE_FOLDER_TOOL_TIMEOUT`), jamais une absence de réponse prise pour un
// oui. Une ouverture entière dure donc au plus deux bornes. Un outil qui échoue
// est une autre erreur (`PRIVATE_FOLDER_TOOL_FAILED`) : Nodal n'a pas pu lire
// ou poser les droits, ce qui ne dit rien du dossier.

import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, win32 } from 'node:path';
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
 * owner, another account let in, a disk that keeps no per-user permissions);
 * entries set on the folder itself let other accounts in, which Nodal does not
 * remove (`PRIVATE_FOLDER_EXPLICIT_ENTRIES`: the remedy is the person's, not a
 * move of the folder for a disk's sake); or Nodal could not read or set its
 * permissions (a tool past its bound, a tool that failed), which says nothing
 * of the folder.
 */
export type PrivateFolderErrorCode =
  | 'PRIVATE_FOLDER_NOT_PRIVATE'
  | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
  | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
  | 'PRIVATE_FOLDER_TOOL_FAILED';

/** The refusals that come from what was read, before anything is written. */
export type PrivateFolderRefusalCode =
  'PRIVATE_FOLDER_NOT_PRIVATE' | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES';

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
      code === 'PRIVATE_FOLDER_NOT_PRIVATE' || code === 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
        ? `The folder ${folder} is not private to the account running Nodal: ${reason}.`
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

/**
 * What to do about entries set on a folder that let other accounts in
 * (`PRIVATE_FOLDER_EXPLICIT_ENTRIES`). Someone set them: Nodal does not undo
 * them, the person does, or chooses another folder.
 */
export const PRIVATE_FOLDER_ENTRIES_ADVICE =
  "Nodal does not remove entries someone set on a folder. Remove them yourself from the folder's " +
  'Security properties, or use another folder (NODALAI_HOME for the Nodal folder, ' +
  'NODALAI_CONFIG_PATH for a config kept elsewhere). The root of a drive holds such entries ' +
  'for every account: use a folder inside it.';

/** A permission Nodal changed, and what it was before: said once, by whoever opened the folder. */
export interface PrivacyChange {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** The change in one line, for a log or a terminal. */
export function describePrivacyChange(change: PrivacyChange): string {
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
  if (!handsDownFullControl(entries, sid)) {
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

/**
 * Read `target` (the folder as the tools are given it) and `files`; a tool
 * that fails or runs past its bound names the folder as `shownAs`.
 */
function readWindows(
  target: string,
  files: readonly string[],
  deadline: number,
  shownAs: string = target,
): Reading {
  const out = runTool(
    shownAs,
    // The program, its arguments and the module path pinned first come from
    // windows-powershell.ts, like every PowerShell Nodal runs.
    windowsPowerShellPath(),
    windowsPowerShellArgs(READ_SCRIPT),
    {
      ...process.env,
      NODAL_WHOAMI: systemToolPath('whoami.exe'),
      NODAL_PRIVATE_PATHS: [target, ...files].join('\n'),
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
 * Read `target` and the files named, within one bound. What could not be read
 * is `PRIVATE_FOLDER_TOOL_FAILED` (or `_TOOL_TIMEOUT`), the folder named as
 * `shownAs`: Nodal could not check, which is never "not private", nor a yes.
 */
function read(
  target: string,
  files: readonly string[],
  deadline: number,
  shownAs: string = target,
): Reading {
  try {
    return HOST_IS_WINDOWS
      ? readWindows(target, files, deadline, shownAs)
      : readPosix(target, files);
  } catch (err) {
    if (err instanceof PrivateFolderError) throw err;
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      shownAs,
      `its permissions could not be read: ${toolOutput(err)}`,
    );
  }
}

/** The end of a phase's bound, starting now. */
function boundFromNow(): number {
  return Date.now() + toolTimeoutMs;
}

// ─── What to do about it ─────────────────────────────────────────────────────

/**
 * What one path needs: nothing, a refusal before anything is written (not
 * Nodal's to change), or a change, with the icacls.exe calls that make it on
 * Windows, in order (none on POSIX, where a change is one `chmod`).
 */
type Need =
  | { readonly refuse: string; readonly code: PrivateFolderRefusalCode }
  | { readonly change: string; readonly icacls: readonly (readonly string[])[] }
  | null;

/** Whether an entry's flags (`OICIID`…) say it was inherited from the folder above. */
function isInherited(flags: string | undefined): boolean {
  const pairs: string[] = (flags ?? '').match(/../g) ?? [];
  return pairs.includes('ID');
}

/** Whether `entries` hand the account `sid` full control down to files and subfolders. */
function handsDownFullControl(entries: readonly string[][], sid: string): boolean {
  return entries.some(
    ([type, flags, rights, , , who]) =>
      type === 'A' &&
      /OI/.test(flags ?? '') &&
      /CI/.test(flags ?? '') &&
      !/IO/.test(flags ?? '') &&
      /^(FA|0x1f01ff)$/.test(rights ?? '') &&
      sddlNamesOf(sid).includes(who ?? ''),
  );
}

/**
 * What Nodal does to a FOLDER's list on Windows, from the list as read: Nodal
 * makes its folder private by setting its three entries on it and by no
 * longer inheriting. It never removes an entry set on the folder itself: one
 * that lets another account in was set by someone, on purpose or by Windows
 * (a drive's root, a folder shared with a second account, a folder restored
 * with its permissions), and it is refused, nothing written, named with what
 * was read, like a folder another account owns.
 *
 *   - CUT (`/inheritance:r`): an entry INHERITED from the folder above lets
 *     another account in. The folder keeps only the entries set on it.
 *   - SET (`/grant:r`, the account, SYSTEM and Administrators, full control
 *     handed down to files and subfolders): before a cut, so that the three
 *     are there once the inherited ones are gone; or when the account does not
 *     have its full control handed down.
 *   - REFUSE: an entry SET ON THE FOLDER lets another account in; or the
 *     folder has no list at all, which no write of entries makes private.
 *
 * Left as they are: deny entries, CREATOR OWNER and OWNER RIGHTS, and the
 * account's other entries (`/grant:r` keeps an entry of the account whose
 * flags differ: measured). Two calls, never one: a single icacls.exe call that
 * did both applied them in an order of its own (measured on CI Windows).
 *
 * `target` is the folder as the tools are given it (resolved once, links
 * followed).
 */
function folderNeed(target: string, sddl: string, sid: string): Need {
  const entries = daclEntries(sddl);
  if (entries === null) {
    return {
      refuse: `it has no access list, so every account may open it (${sddl}): the disk does not keep per-user permissions`,
      code: 'PRIVATE_FOLDER_NOT_PRIVATE',
    };
  }
  const setOnIt = othersLetIn(
    entries.filter(([, flags]) => !isInherited(flags)),
    sid,
  );
  if (setOnIt.length > 0) {
    return {
      refuse: `entries set on the folder itself let other accounts in (${setOnIt.join(', ')}: ${daclText(sddl)})`,
      code: 'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
    };
  }
  const cut =
    othersLetIn(
      entries.filter(([, flags]) => isInherited(flags)),
      sid,
    ).length > 0;
  if (!cut && handsDownFullControl(entries, sid)) return null;
  const icacls: string[][] = [
    [target, '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
  ];
  // MUTATION (mutation/1217-cut-removed, never merged): inheritance is never cut.
  return { change: folderDaclFault(sddl, sid) ?? 'its access list is not private', icacls };
}

function needOf(target: string, seen: Seen, me: string | number, isFolder: boolean): Need {
  if ('sddl' in seen) {
    const sid = String(me);
    const owner = ownerFault(seen.sddl, sid);
    if (owner !== null) return { refuse: owner, code: 'PRIVATE_FOLDER_NOT_PRIVATE' };
    if (isFolder) return folderNeed(target, seen.sddl, sid);
    // A secret FILE is Nodal's own data, written by it in a folder already
    // private: `/reset` sets it back to what it inherits from that folder,
    // which removes an entry set on it. The folder is a place the person may
    // have chosen or shared: there, Nodal undoes nothing.
    const access = fileDaclFault(seen.sddl, sid);
    return access === null ? null : { change: access, icacls: [[target, '/reset']] };
  }
  if (seen.uid !== me) {
    return {
      refuse: `it belongs to user ${seen.uid}, not to the user running Nodal (${me})`,
      code: 'PRIVATE_FOLDER_NOT_PRIVATE',
    };
  }
  if ((seen.mode & 0o077) !== 0) {
    return { change: `its mode ${seen.mode.toString(8)} lets other users in`, icacls: [] };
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

/** What `planPrivacy` decides. */
export type PrivacyPlan =
  | { readonly refuse: string; readonly code: PrivateFolderRefusalCode }
  | {
      /** The paths whose permissions are written, the folder (as `dir`) first. */
      readonly change: readonly string[];
      readonly why: string;
      /** Windows: the icacls.exe calls, in the order they run. Empty on POSIX. */
      readonly icacls: readonly (readonly string[])[];
    };

/**
 * Plan what to do for `reading`, the reading of `dir` and its secret files:
 * the first thing that is not Nodal's to change refuses the whole, before
 * anything is written; otherwise the paths whose permissions must be written,
 * why, and the calls that write them. Pure: read in, plan out.
 *
 * `target` is the folder as it was read and as the tools are given it: `dir`
 * resolved once (a junction or a link followed). `dir` names it in what is
 * said and in `change`.
 */
export function planPrivacy(dir: string, reading: Reading, target: string = dir): PrivacyPlan {
  const paths: [string, string, Seen, boolean][] = [
    [dir, target, reading.folder, true],
    ...[...reading.files].map(([p, s]): [string, string, Seen, boolean] => [p, p, s, false]),
  ];
  const change: string[] = [];
  const why: string[] = [];
  const icacls: (readonly string[])[] = [];
  for (const [path, toolPath, seen, isFolder] of paths) {
    const need = needOf(toolPath, seen, reading.me, isFolder);
    if (need === null) continue;
    if ('refuse' in need) return { refuse: within(dir, path, need.refuse), code: need.code };
    change.push(path);
    why.push(within(dir, path, need.change));
    icacls.push(...need.icacls);
  }
  return { change, why: why.join('; '), icacls };
}

/** What `assertPrivateFolder` refuses in `reading`, with its code, or null. */
function faultOf(
  dir: string,
  reading: Reading,
): { readonly code: PrivateFolderRefusalCode; readonly reason: string } | null {
  const plan = planPrivacy(dir, reading);
  if ('refuse' in plan) return { code: plan.code, reason: plan.refuse };
  return plan.change.length > 0 ? { code: 'PRIVATE_FOLDER_NOT_PRIVATE', reason: plan.why } : null;
}

/**
 * Write what `plan` says, then read the permissions again, all before
 * `deadline` (one bound for the phase).
 *
 * Windows: the icacls.exe calls of the plan, in their order: for the folder,
 * its three entries set, then inheritance cut when it must be; then each
 * secret file set back to what it inherits from the folder (`/reset`). Each
 * call on the folder is one pass over what it holds; a call cut short leaves
 * the folder's own list as it was (measured on 20,000 files, CI Windows), so a
 * pass cut short is seen as not private, and done again, at the next opening.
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
  target: string,
  files: readonly string[],
  plan: { readonly change: readonly string[]; readonly icacls: readonly (readonly string[])[] },
  deadline: number,
): Reading {
  if (HOST_IS_WINDOWS) {
    const icacls = systemToolPath('icacls.exe');
    for (const args of plan.icacls) {
      runTool(dir, icacls, args, process.env, 'setting the permissions', deadline);
    }
    return readWindows(target, files, deadline, dir);
  }
  for (const p of plan.change) chmodSync(p === dir ? target : p, p === dir ? 0o700 : 0o600);
  return readPosix(target, files);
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
  const fault = faultOf(key, read(resolvedOnce(key), named, boundFromNow(), key));
  if (fault !== null) throw new PrivateFolderError(fault.code, dir, fault.reason);
  rememberPrivate(key, named);
}

/**
 * The folder as the tools are given it: `dir` with its links and junctions
 * followed, resolved ONCE, and that same path goes to the reader and to the
 * writer. Get-Acl and icacls.exe, given a junction, read and change the
 * junction itself, not the folder where the files go (measured on CI Windows,
 * #1217). A path that is not there has nothing to resolve: it is given as it
 * is, and reading it fails, said.
 */
function resolvedOnce(dir: string): string {
  if (!existsSync(dir)) return dir;
  try {
    return realpathSync(dir);
  } catch (err) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      dir,
      `its path could not be resolved: ${toolOutput(err)}`,
    );
  }
}

/**
 * Create `dir` if needed and make it, and those of `files` that are there,
 * private to the account running Nodal. Returns what was changed, with what
 * there was: empty when everything already was (the common case, read only).
 *
 * Reads first, owners and lists. Something that belongs to another account,
 * and a folder whose own entries let another account in, are refused, and
 * NOTHING is changed: Nodal does not take a folder away from an account that
 * may need it (a service, a container user), nor undo what someone set
 * (`folderNeed`). Otherwise the permissions are written (`writeAndRead`) and
 * read again: private, or a refusal with what was read. Throws
 * `PrivateFolderError` when it cannot be made private (another owner, entries
 * set on the folder, a disk that keeps no per-user permissions, a tool past
 * its bound).
 */
export function makeFolderPrivate(dir: string, files: readonly string[] = []): PrivacyChange[] {
  const key = resolve(dir);
  const named = files.map((f) => resolve(f));
  mkdirSync(key, { recursive: true, mode: 0o700 });
  if (alreadyPrivate(key, named)) return [];
  const target = resolvedOnce(key);
  const before = read(target, named, boundFromNow(), key);
  const plan = planPrivacy(key, before, target);
  if ('refuse' in plan) {
    throw new PrivateFolderError(plan.code, dir, `${plan.refuse}; nothing was changed`);
  }
  if (plan.change.length === 0) {
    rememberPrivate(key, named);
    return [];
  }
  // From here on, a refusal may come after some paths were changed: each one
  // says which paths were being changed, and what they were.
  const unfinished = unfinishedChange(key, before, plan.change);
  let after: Reading;
  try {
    after = writeAndRead(key, target, named, plan, boundFromNow());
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
      `${fault.reason}, read again after Nodal set the permissions. ${unfinished}`,
      'setting',
    );
  }
  const changes = plan.change.map((path) => {
    const was = path === key ? before.folder : before.files.get(path);
    const now = path === key ? after.folder : after.files.get(path);
    return { path, before: was ? shown(was) : '?', after: now ? shown(now) : '?' };
  });
  rememberPrivate(key, named);
  return changes;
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
