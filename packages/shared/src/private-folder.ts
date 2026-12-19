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
//   - Windows : personne d'autre que le compte de Nodal, SYSTEM et le groupe
//     Administrateurs (ADMITTED_WINDOWS_PRINCIPALS, la convention d'OpenSSH
//     pour les clés privées) ne peut CHANGER le dossier ; le propriétaire est
//     l'un des trois ; le dossier transmet au compte le contrôle total, aux
//     fichiers et aux sous-dossiers ; aucune entrée HÉRITÉE n'ouvre à un autre,
//     pas même en lecture. Une entrée POSÉE sur le dossier qui laisse un autre
//     compte LIRE, et rien de plus, est laissée et dite (`FolderReader`) : un
//     outil tiers en pose ainsi sur les dossiers du profil (mesuré sur une
//     installation réelle), et ce qui doit rester fermé porte sa propre liste.
//     Une entrée de REFUS n'ouvre rien et ne compte pas.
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
// chemin complet, quel que soit le dossier (mesuré). Et un dossier peut porter
// une entrée de lecture posée pour un autre, que Nodal laisse : un fichier qui
// en hérite est lisible par cet autre. Un fichier secret porte donc SA liste
// (le compte, SYSTEM, Administrateurs, rien d'hérité : la convention d'OpenSSH),
// posée sur un fichier neuf avant son premier octet (`protectNewSecretFile`),
// et donnée en place à un fichier déjà là qui ne l'a pas.
//
// ÉCRIRE LES DROITS, seulement quand il le faut, et sans jamais défaire ce que
// quelqu'un a posé sur un dossier : on lit d'abord (propriétaire et listes), on
// refuse sans rien y changer un dossier ou un fichier d'un autre compte, et un
// dossier dont une entrée POSÉE SUR LUI (pas héritée) laisse un autre compte
// faire plus que lire (`entryLets`). Sinon, sous Windows, Nodal pose ses trois
// entrées sur le dossier puis cesse d'hériter (`folderNeed`), et donne à chaque
// fichier secret sa propre liste (`secretFileNeed`) ; sous POSIX, un chmod par
// chemin. La différence est voulue : un fichier secret est une donnée de Nodal,
// et ce qu'on a posé sur lui est retiré (`/remove:g`, par des appels qui ne font
// jamais que resserrer) ; le dossier est un lieu que
// la personne a pu choisir ou partager, et Nodal n'y défait rien. Ce qui a
// changé est rendu, avec ce qu'il y avait ; un refus venu après le début de
// l'écriture dit ce qui était en train de changer.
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
// 0,8 s froid, pour TOUS les dossiers d'une ouverture ensemble
// (`makeFoldersPrivate` : le dossier de Nodal, ses dossiers à liste propre,
// celui d'une config gardée ailleurs) ; une écriture, au plus deux icacls.exe
// par dossier, chacun une passe sur tout ce qu'il contient (1,7 à 2,2 s par
// appel pour 20 000 fichiers sur CI Windows, run 50439925145), deux ou trois par
// fichier secret, puis UNE lecture d'après pour les dossiers changés. Un
// dossier est lu UNE fois par processus (`knownPrivate`, plus bas) : un
// démarrage lit trois fois, une par processus qui l'ouvre (`up`, le runner, le
// tableau de bord). Un fichier secret NEUF reçoit sa liste par deux icacls.exe,
// jugés par leur code de sortie et pas relus : 39 ms par écriture secrète en
// tout (médiane, run 50450365196), dont 32 ms pour les deux appels.
//
// Une borne par phase (`SYSTEM_TOOL_TIMEOUT_MS`), la lecture, puis l'écriture
// avec sa relecture ; la dépasser est une erreur à part
// (`PRIVATE_FOLDER_TOOL_TIMEOUT`), jamais une absence de réponse prise pour un
// oui. Une ouverture entière dure donc au plus deux bornes, quel que soit son
// nombre de dossiers : l'écriture de TOUS les dossiers d'une ouverture et leur
// relecture partagent la seconde (avant #1217, chaque dossier avait la sienne).
// Un dossier qui n'a pas encore sa liste (la base, ou un dossier du registre
// du dossier de Nodal déjà plein, NODAL_HOME_FOLDERS, #1295) coûte deux appels
// qui passent chacun sur tout ce qu'il contient, et c'est la SOMME de tous les
// dossiers écrits dans une ouverture qui partage la borne. Deux rythmes ont été
// mesurés sur CI Windows : 1,7 à 2,2 s par appel pour 20 000 fichiers (run
// 50439925145), et 9,1 s pour 100 000 fichiers, lecture, deux appels et
// relecture compris (run 50507165561). 120 s couvrent donc de 550 000 à
// 1 300 000 fichiers environ, et de 310 000 à 740 000 sur un runner 1,78 fois
// plus lent (#1044). Au-delà, le démarrage est refusé
// (`PRIVATE_FOLDER_TOOL_TIMEOUT`) à CHAQUE fois, puisque chaque passage
// recommence au début : il faut poser la liste à la main. Seul un dossier qui
// n'est pas déjà privé prend ce chemin ; la base qu'a laissée `main` l'est (lu
// sur une installation réelle). Un appel coupé laisse la liste du dossier lui-même telle qu'elle
// était : Windows passe la liste aux descendants avant de la poser sur le
// dossier. MESURÉ pour `/restore` (run 50409525320), `/remove:g` (run
// 50439925145), et pour `/grant:r` et `/inheritance:r` sur 100 000 fichiers,
// avec un second compte (#1295, run 50507165561) : `/grant:r` coupé, le dossier
// est inchangé ; `/inheritance:r` coupé après un `/grant:r` entier, il porte
// ses trois entrées mais n'est pas protégé et garde l'entrée héritée. Les deux
// sont donc vus non privés, et le démarrage suivant refait le passage en
// entier, DEPUIS LE DÉBUT (Windows reparcourt tout l'arbre) : aucun « privé »
// n'est lu sur un passage inachevé. Le premier passage sur un dossier déjà
// plein a coûté 9,1 s pour 100 000 fichiers (lecture, deux appels, relecture,
// même run). Un outil qui échoue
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
 * account let in, a disk that keeps no per-user permissions); it, or one of
 * its secret files, belongs to another account (`PRIVATE_FOLDER_OTHER_OWNER`:
 * the owner follows a path that is copied, restored or moved, so the remedy is
 * to give it back to the account, never to move it); an entry set on one of
 * its secret files that Nodal cannot remove (`PRIVATE_FOLDER_FILE_ENTRIES`:
 * the remedy is that file's, not the folder's);
 * entries set on the folder itself let other accounts do more than read it,
 * which Nodal does not remove (`PRIVATE_FOLDER_EXPLICIT_ENTRIES`: the remedy is
 * the person's, not a move of the folder for a disk's sake); or Nodal could not
 * read or set its permissions (a tool past its bound, a tool that failed),
 * which says nothing of the folder.
 */
export type PrivateFolderErrorCode =
  | 'PRIVATE_FOLDER_NOT_PRIVATE'
  | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
  | 'PRIVATE_FOLDER_OTHER_OWNER'
  | 'PRIVATE_FOLDER_FILE_ENTRIES'
  | 'PRIVATE_FOLDER_TOOL_TIMEOUT'
  | 'PRIVATE_FOLDER_TOOL_FAILED';

/** The refusals that come from what was read, before anything is written. */
export type PrivateFolderRefusalCode =
  | 'PRIVATE_FOLDER_NOT_PRIVATE'
  | 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
  | 'PRIVATE_FOLDER_OTHER_OWNER'
  | 'PRIVATE_FOLDER_FILE_ENTRIES';

/** Whether `code` is a refusal for what was read, not a tool that failed. */
export function isPrivacyRefusal(code: PrivateFolderErrorCode): code is PrivateFolderRefusalCode {
  return (
    code === 'PRIVATE_FOLDER_NOT_PRIVATE' ||
    code === 'PRIVATE_FOLDER_EXPLICIT_ENTRIES' ||
    code === 'PRIVATE_FOLDER_OTHER_OWNER' ||
    code === 'PRIVATE_FOLDER_FILE_ENTRIES'
  );
}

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
      isPrivacyRefusal(code)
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
 * What to do about a path of the Nodal folder that belongs to another account
 * (`PRIVATE_FOLDER_OTHER_OWNER`). Its owner was kept when it was copied,
 * restored or moved, so moving it again would change nothing; Nodal does not
 * take ownership on its own.
 */
export const PRIVATE_FOLDER_OWNER_ADVICE =
  'Nodal does not change who owns a path. Make the account running Nodal the owner of the ' +
  'path named above, then start Nodal again: on Windows, in its Properties, Security tab, ' +
  'Advanced, Owner; on Linux and macOS, with chown. Moving the folder keeps its owner. The ' +
  'root of a drive belongs to the system: use a folder inside it.';

/**
 * What to do about an entry set on a secret FILE that Nodal cannot remove
 * (`PRIVATE_FOLDER_FILE_ENTRIES`): the file is in the right folder, and
 * another folder would start Nodal without it.
 */
export const PRIVATE_FILE_ENTRY_ADVICE =
  'Remove the entry named above in the Properties, Security tab of the file named above, ' +
  'then start Nodal again.';

/** A permission Nodal changed, and what it was before: said once, by whoever opened the folder. */
export interface PrivacyChange {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/**
 * An entry set on a folder that lets another account READ it, and nothing
 * more (`entryLets`): Nodal leaves it, and returns it, for whoever opened the
 * folder to say. Facts only: what to tell the person is the caller's.
 */
export interface FolderReader {
  /** The folder, as Nodal names it. */
  readonly folder: string;
  /** Who, as the entry names them: a SID, or an alias of SDDL (BU, AU, WD…). */
  readonly who: string;
  /** The entry, as read: `(A;OICI;0x1200a9;;;S-1-…)`. */
  readonly entry: string;
}

/** What opening a folder found: what Nodal changed, and the readers it left. */
export interface FolderPrivacy {
  readonly changes: readonly PrivacyChange[];
  readonly readers: readonly FolderReader[];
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

/**
 * Ce qu'un droit « lire » peut contenir, et rien d'autre : lire les données,
 * les attributs étendus, les attributs, exécuter (traverser), lire la liste
 * des droits, synchroniser. C'est `0x1200a9`, « Lecture et exécution » dans
 * l'onglet Sécurité de Windows.
 */
export const READ_AND_EXECUTE_MASK = 0x1200a9;

// Les droits d'une entrée SDDL écrits en lettres, pour un fichier ou un
// dossier : génériques, standard, ceux du fichier, et ceux que Windows écrit
// avec les lettres de l'annuaire (mêmes bits bas). Une lettre absente d'ici
// n'est pas comprise : l'entrée compte alors comme « changer » (échec fermé).
const SDDL_RIGHTS: Readonly<Record<string, number>> = {
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
  RC: 0x20000,
  SD: 0x10000,
  WD: 0x40000,
  WO: 0x80000,
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
};

// Ce que valent les droits génériques sur un fichier ou un dossier.
const GENERIC_FILE_MAPPING: readonly (readonly [number, number])[] = [
  [0x80000000, 0x120089],
  [0x40000000, 0x120116],
  [0x20000000, 0x1200a0],
  [0x10000000, 0x1f01ff],
];

/**
 * The access mask the rights field of an SDDL entry grants on a file or a
 * folder, generic rights mapped to the file rights they stand for; null
 * when the field is not understood (an unknown letter pair, an empty field).
 */
export function fileRightsMask(rights: string): number | null {
  let mask: number;
  if (/^0x[0-9a-f]+$/i.test(rights)) {
    mask = Number.parseInt(rights.slice(2), 16);
  } else {
    if (rights.length === 0 || rights.length % 2 !== 0) return null;
    mask = 0;
    for (const pair of rights.match(/../g) ?? []) {
      const bits = SDDL_RIGHTS[pair];
      if (bits === undefined) return null;
      mask = (mask | bits) >>> 0;
    }
  }
  for (const [generic, file] of GENERIC_FILE_MAPPING) {
    if ((mask & generic) >>> 0 !== 0) mask = ((mask & ~generic) | file) >>> 0;
  }
  return mask >>> 0;
}

/**
 * What one entry of an access list lets its principal do: `nothing` (a deny
 * entry, or an allow entry that grants no right), `read` (only bits of
 * READ_AND_EXECUTE_MASK), or `change` (anything else). An entry the reader
 * does not understand, its type or its rights, is `change`: the check fails
 * closed.
 */
export function entryLets(type: string, rights: string): 'nothing' | 'read' | 'change' {
  if (/^(D|OD|XD)$/.test(type)) return 'nothing';
  if (type !== 'A') return 'change';
  const mask = fileRightsMask(rights);
  if (mask === null) return 'change';
  if (mask === 0) return 'nothing';
  return (mask & ~READ_AND_EXECUTE_MASK) >>> 0 === 0 ? 'read' : 'change';
}

/** The entries of `entries` that ALLOW someone not admitted, whatever they allow. */
function othersEntries(entries: readonly string[][], sid: string): string[][] {
  return entries.filter(
    ([type, , , , , who]) => /^(A|OA|XA|ZA)$/.test(type ?? '') && !admitted(who ?? '', sid),
  );
}

/** Who `entries` name, each once, in their order. */
function whoOf(entries: readonly string[][]): string[] {
  return [...new Set(entries.map((e) => e[5] ?? '?'))];
}

/** The principals an entry of `entries` ALLOWS that are not admitted. */
function othersLetIn(entries: readonly string[][], sid: string): string[] {
  return whoOf(othersEntries(entries, sid));
}

/** Whether the access list in `sddl` is protected: it inherits nothing from its folder. */
function isProtected(sddl: string): boolean {
  return /D:[A-Z]*P/.test(/D:[A-Z]*/.exec(sddl)?.[0] ?? '');
}

/**
 * What is wrong with the access list of a secret FILE: it must be its own
 * (the OpenSSH convention for a private key): protected, nothing inherited,
 * and no entry that allows anyone but the admitted. A file that inherits from
 * its folder takes whatever the folder hands down, and a folder may hand down
 * a read entry someone set on it (`folderNeed` leaves those).
 */
function fileDaclFault(sddl: string, sid: string): string | null {
  const entries = daclEntries(sddl);
  if (entries === null) return `it has no access list, so every account may open it (${sddl})`;
  const others = othersLetIn(entries, sid);
  if (others.length > 0) {
    return `its access list lets other accounts in (${others.join(', ')}: ${daclText(sddl)})`;
  }
  if (!isProtected(sddl) || entries.some(([, flags]) => isInherited(flags))) {
    return `it inherits its permissions from its folder instead of carrying its own (${daclText(sddl)})`;
  }
  return null;
}

/**
 * What is wrong with `sddl` (owner and access list, as Windows writes them) for
 * a private folder of the account `sid`, or null when nothing is: the rule of
 * `folderNeed`, read without writing. An entry set on the folder that lets
 * another account read it, and nothing more, is not a fault.
 */
export function privateFolderFault(sddl: string, sid: string): string | null {
  const owner = ownerFault(sddl, sid);
  if (owner !== null) return owner;
  const need = folderNeed('', sddl, sid);
  if (need === null) return null;
  return 'refuse' in need ? need.refuse : need.change;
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

/**
 * The account running this process, as the reader last read it: a new secret
 * file is given its list without a second reading first. On `globalThis`, like
 * `knownPrivate`: it belongs to the process.
 */
const account_: { sid?: string } = ((): { sid?: string } => {
  const slot = Symbol.for('nodal-agents.shared.private-folder-account');
  const g = globalThis as unknown as Record<symbol, { sid?: string } | undefined>;
  return (g[slot] ??= {});
})();

/** A folder to read: as the tools are given it, the files named in it, and how Nodal names it. */
export interface ToRead {
  readonly target: string;
  readonly files: readonly string[];
  readonly shownAs: string;
}

/**
 * Turn the reader's lines into one Reading per folder, in the order the paths
 * were given: the account first, then one line per path, each folder and its
 * files. The lines are counted: one line too many or too few would give a
 * path another's list, or make a secret file read as absent, so either is a
 * failure of the reading, with both numbers; so is an empty line where a path
 * was answered. A folder the reader did not find is a failure naming it.
 */
export function windowsReadings(folders: readonly ToRead[], lines: readonly string[]): Reading[] {
  const [account, ...rest] = lines;
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(account ?? '')?.[1];
  if (sid === undefined) {
    throw new Error(`the permissions reader answered: ${lines.join(' | ') || 'nothing'}`);
  }
  const asked = folders.reduce((n, f) => n + 1 + f.files.length, 0);
  if (rest.length !== asked || rest.some((line) => line.trim() === '')) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      folders[0]?.shownAs ?? '?',
      `its permissions could not be read: the permissions reader gave ${rest.length} line(s) ` +
        `for ${asked} path(s), each one expected not empty: ${lines.join(' | ')}`,
    );
  }
  account_.sid = sid;
  let at = 0;
  return folders.map((f) => {
    const folder = rest[at++];
    if (folder === undefined || folder === '-') {
      throw new PrivateFolderError(
        'PRIVATE_FOLDER_TOOL_FAILED',
        f.shownAs,
        `its permissions could not be read: the permissions reader answered: ${lines.join(' | ')}`,
      );
    }
    const seen = new Map<string, Seen>();
    for (const file of f.files) {
      const line = rest[at++];
      if (line !== undefined && line !== '-') seen.set(file, { sddl: line.trim() });
    }
    return { me: sid, folder: { sddl: folder.trim() }, files: seen };
  });
}

/**
 * Read every folder of `folders` and its files in ONE PowerShell call; a tool
 * that fails or runs past its bound names the first folder.
 */
function readWindows(folders: readonly ToRead[], deadline: number): Reading[] {
  const out = runTool(
    folders[0]?.shownAs ?? '?',
    // The program, its arguments and the module path pinned first come from
    // windows-powershell.ts, like every PowerShell Nodal runs.
    windowsPowerShellPath(),
    windowsPowerShellArgs(READ_SCRIPT),
    {
      ...process.env,
      NODAL_WHOAMI: systemToolPath('whoami.exe'),
      NODAL_PRIVATE_PATHS: folders.flatMap((f) => [f.target, ...f.files]).join('\n'),
    },
    'reading the permissions',
    deadline,
  );
  return windowsReadings(folders, out.trim().split(/\r?\n/));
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
 * Read the folders of `folders` and their files, within one bound: on Windows
 * in one call, whatever their number. What could not be read is
 * `PRIVATE_FOLDER_TOOL_FAILED` (or `_TOOL_TIMEOUT`), the folder named as its
 * `shownAs`: Nodal could not check, which is never "not private", nor a yes.
 */
function read(folders: readonly ToRead[], deadline: number): Reading[] {
  try {
    return HOST_IS_WINDOWS
      ? readWindows(folders, deadline)
      : folders.map((f) => readPosix(f.target, f.files));
  } catch (err) {
    if (err instanceof PrivateFolderError) throw err;
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      folders[0]?.shownAs ?? '?',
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
 * Nodal's to change), or what it finds: why its permissions are written (null
 * when they are not), with the icacls.exe calls that write them on Windows, in
 * order (none on POSIX, where a change is one `chmod`), and the entries set on
 * a folder that let another account read it, left as they are.
 */
type Need =
  | { readonly refuse: string; readonly code: PrivateFolderRefusalCode }
  | {
      readonly change: string | null;
      readonly icacls: readonly (readonly string[])[];
      readonly readers: readonly { readonly who: string; readonly entry: string }[];
    }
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
 * What Nodal does to a FOLDER's list on Windows, from the list as read. The
 * rule: nobody but the account, SYSTEM and Administrators may CHANGE the
 * folder, and nothing it inherits lets anyone else in. Nodal makes it so by
 * setting its three entries on it and by no longer inheriting. It never
 * removes an entry set on the folder itself: that entry was set by someone, on
 * purpose or by a program (a drive's root, a folder shared with a second
 * account, a third-party tool that lets its own group read the profile's
 * folders: measured on a real installation).
 *
 *   - CUT (`/inheritance:r`): an entry INHERITED from the folder above lets
 *     another account in, reading included. The folder keeps only the entries
 *     set on it.
 *   - SET (`/grant:r`, the account, SYSTEM and Administrators, full control
 *     handed down to files and subfolders): before a cut, so that the three
 *     are there once the inherited ones are gone; or when the account does not
 *     have its full control handed down.
 *   - REFUSE: an entry SET ON THE FOLDER lets another account do more than
 *     read (`entryLets`: unknown rights, types and generic rights other than
 *     read and execute count as more); or the folder has no list at all, which
 *     no write of entries makes private.
 *   - LEAVE, AND SAY: an entry set on the folder that lets another account
 *     read, and nothing more. It is returned (`readers`); whoever opened the
 *     folder says it. What must stay closed carries its own list.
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
  const lets = (e: readonly string[]): 'nothing' | 'read' | 'change' =>
    entryLets(e[0] ?? '', e[2] ?? '');
  const others = othersEntries(entries, sid).filter((e) => lets(e) !== 'nothing');
  const setOnIt = others.filter(([, flags]) => !isInherited(flags));
  const changers = setOnIt.filter((e) => lets(e) === 'change');
  if (changers.length > 0) {
    return {
      refuse: `entries set on the folder itself let other accounts do more than read it (${whoOf(changers).join(', ')}: ${daclText(sddl)})`,
      code: 'PRIVATE_FOLDER_EXPLICIT_ENTRIES',
    };
  }
  const readers = setOnIt.map((e) => ({ who: e[5] ?? '?', entry: `(${e.join(';')})` }));
  const inherited = whoOf(others.filter(([, flags]) => isInherited(flags)));
  const cut = inherited.length > 0;
  if (!cut && handsDownFullControl(entries, sid)) {
    return readers.length > 0 ? { change: null, icacls: [], readers } : null;
  }
  const icacls: string[][] = [
    [target, '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
  ];
  if (cut) icacls.push([target, '/inheritance:r']);
  return {
    change: cut
      ? `entries it inherits from the folder above let other accounts in (${inherited.join(', ')}: ${daclText(sddl)})`
      : `its access list does not hand the account full control down to what it holds (${daclText(sddl)})`,
    icacls,
    readers,
  };
}

function needOf(target: string, seen: Seen, me: string | number, isFolder: boolean): Need {
  if ('sddl' in seen) {
    const sid = String(me);
    const owner = ownerFault(seen.sddl, sid);
    if (owner !== null) return { refuse: owner, code: 'PRIVATE_FOLDER_OTHER_OWNER' };
    return isFolder ? folderNeed(target, seen.sddl, sid) : secretFileNeed(target, seen.sddl, sid);
  }
  if (seen.uid !== me) {
    return {
      refuse: `it belongs to user ${seen.uid}, not to the user running Nodal (${me})`,
      code: 'PRIVATE_FOLDER_OTHER_OWNER',
    };
  }
  if ((seen.mode & 0o077) !== 0) {
    return {
      change: `its mode ${seen.mode.toString(8)} lets other users in`,
      icacls: [],
      readers: [],
    };
  }
  return null;
}

/**
 * What a secret FILE needs, IN PLACE, from its list as read: nothing when its
 * list is its own (protected, nobody else let in); otherwise its three entries
 * set (`/grant:r`, the account, SYSTEM and Administrators, full control), then
 * nothing inherited (`/inheritance:r`), then, for each account an entry SET ON
 * THE FILE lets in, what that entry grants removed (`/remove:g`, by SID). An
 * entry set on the file survives the first two calls (measured on CI Windows,
 * #1217): the third call is what takes it away.
 *
 * Each call only narrows the file, or sets the three admitted entries: none
 * lets the folder's entries in again, so a repair cut after any call (a tool
 * that fails, or runs past its bound) leaves the file at most as open as it
 * was, never more, whatever its folder hands down (a read entry set on the
 * Nodal folder included). `/reset`, used before, made the file inherit from
 * its folder first: for that instant, or for good when a later call did not
 * finish, an account that may read the folder could read the secret. A
 * secret file is Nodal's own data: what someone set on it is undone, unlike
 * what is set on a folder.
 *
 * icacls.exe takes a SID, never an alias of SDDL: an alias whose SID Nodal
 * does not know (`sidOfPrincipal`) refuses the opening, naming the file and
 * the entry, for the person to remove (`PRIVATE_FOLDER_FILE_ENTRIES`).
 *
 * The content is never rewritten: a copy written and renamed in its place
 * could lose a version written meanwhile.
 */
function secretFileNeed(target: string, sddl: string, sid: string): Need {
  const access = fileDaclFault(sddl, sid);
  if (access === null) return null;
  const setForOthers = whoOf(
    othersEntries(daclEntries(sddl) ?? [], sid).filter(([, flags]) => !isInherited(flags)),
  );
  const unnamed = setForOthers.filter((who) => sidOfPrincipal(who) === null);
  if (unnamed.length > 0) {
    return {
      refuse: `an entry set on the file lets ${unnamed.join(', ')} in, an alias of SDDL that Nodal cannot turn into the SID icacls.exe needs to remove it (${daclText(sddl)})`,
      code: 'PRIVATE_FOLDER_FILE_ENTRIES',
    };
  }
  return {
    change: access,
    icacls: [
      ...ownListCalls(target, sid),
      ...setForOthers.map((who) => [target, '/remove:g', `*${sidOfPrincipal(who)}`]),
    ],
    readers: [],
  };
}

/**
 * The SIDs of some of the aliases SDDL writes for accounts and groups whose
 * SID is the same on every machine ("SID strings", Microsoft's SDDL
 * reference): the usual ones, not all (built-in groups such as Backup
 * Operators are not here). An alias relative to a machine or a domain (LA, LG,
 * DU, DA…) cannot be: its SID depends on where the entry was set. An alias not
 * here is refused, said, never guessed.
 */
const SDDL_ALIAS_SIDS: Readonly<Record<string, string>> = {
  WD: 'S-1-1-0',
  CO: 'S-1-3-0',
  CG: 'S-1-3-1',
  OW: 'S-1-3-4',
  NU: 'S-1-5-2',
  IU: 'S-1-5-4',
  SU: 'S-1-5-6',
  AN: 'S-1-5-7',
  PS: 'S-1-5-10',
  AU: 'S-1-5-11',
  RC: 'S-1-5-12',
  SY: 'S-1-5-18',
  LS: 'S-1-5-19',
  NS: 'S-1-5-20',
  WR: 'S-1-5-33',
  BA: 'S-1-5-32-544',
  BU: 'S-1-5-32-545',
  BG: 'S-1-5-32-546',
  PU: 'S-1-5-32-547',
  RU: 'S-1-5-32-554',
  RD: 'S-1-5-32-555',
  AC: 'S-1-15-2-1',
};

/** The SID of `principal` as an entry names it (a SID, or a known alias), or null. */
function sidOfPrincipal(principal: string): string | null {
  if (/^S-1(-\d+)+$/.test(principal)) return principal;
  return SDDL_ALIAS_SIDS[principal] ?? null;
}

/** The two calls that give the file `target` the list of a secret file. */
function ownListCalls(target: string, sid: string): string[][] {
  return [
    [target, '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'],
    [target, '/inheritance:r'],
  ];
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
      /** Entries set on the folder that let another account read it: left, to be said. */
      readonly readers: readonly FolderReader[];
    };

/**
 * Plan what to do for `reading`, the reading of `dir` and its secret files:
 * the first thing that is not Nodal's to change refuses the whole, before
 * anything is written; otherwise the paths whose permissions must be written,
 * why, the calls that write them, and the readers left. Pure: read in, plan
 * out.
 *
 * `target` is the folder as it was read and as the tools are given it: `dir`
 * resolved once (a junction or a link followed). `dir` names it in what is
 * said and in `change`.
 *
 * `folder: 'check'`: the folder is read, never changed (the folder of a config
 * kept elsewhere is the person's): a change it would need refuses the whole,
 * as not private. Its secret files are Nodal's, and still receive their list.
 */
export function planPrivacy(
  dir: string,
  reading: Reading,
  target: string = dir,
  folder: 'change' | 'check' = 'change',
): PrivacyPlan {
  const paths: [string, string, Seen, boolean][] = [
    [dir, target, reading.folder, true],
    ...[...reading.files].map(([p, s]): [string, string, Seen, boolean] => [p, p, s, false]),
  ];
  const change: string[] = [];
  const why: string[] = [];
  const icacls: (readonly string[])[] = [];
  const readers: FolderReader[] = [];
  for (const [path, toolPath, seen, isFolder] of paths) {
    const need = needOf(toolPath, seen, reading.me, isFolder);
    if (need === null) continue;
    if ('refuse' in need) return { refuse: within(dir, path, need.refuse), code: need.code };
    readers.push(...need.readers.map((r) => ({ folder: path, ...r })));
    if (need.change === null) continue;
    if (isFolder && folder === 'check') {
      return { refuse: need.change, code: 'PRIVATE_FOLDER_NOT_PRIVATE' };
    }
    change.push(path);
    why.push(within(dir, path, need.change));
    icacls.push(...need.icacls);
  }
  return { change, why: why.join('; '), icacls, readers };
}

/** What `plan` refuses, with its code, or null: a refusal, or something left to change. */
function faultOf(
  plan: PrivacyPlan,
): { readonly code: PrivateFolderRefusalCode; readonly reason: string } | null {
  if ('refuse' in plan) return { code: plan.code, reason: plan.refuse };
  return plan.change.length > 0 ? { code: 'PRIVATE_FOLDER_NOT_PRIVATE', reason: plan.why } : null;
}

/**
 * Write what `plan` says for the folder `dir`, before `deadline` (one bound
 * for the phase, shared by every folder of an opening). The reading after is
 * the caller's: one for every folder changed (`makeFoldersPrivate`).
 *
 * Windows: the icacls.exe calls of the plan, in their order: for the folder,
 * its three entries set, then inheritance cut when it must be; then each
 * secret file given its own list (`secretFileNeed`). Each
 * call on the folder is one pass over what it holds; a call cut short leaves
 * the folder's own list as it was (inferred for these two calls: measured on
 * 20,000 files for `/restore`, run 50409525320, and `/remove:g`, run
 * 50439925145, never for `/grant:r` or `/inheritance:r`), so a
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
function writePlan(
  dir: string,
  target: string,
  plan: { readonly change: readonly string[]; readonly icacls: readonly (readonly string[])[] },
  deadline: number,
): void {
  if (HOST_IS_WINDOWS) {
    const icacls = systemToolPath('icacls.exe');
    for (const args of plan.icacls) {
      runTool(dir, icacls, args, process.env, 'setting the permissions', deadline);
    }
    return;
  }
  for (const p of plan.change) chmodSync(p === dir ? target : p, p === dir ? 0o700 : 0o600);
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
 * for a folder Nodal does not own (NODALAI_CONFIG_PATH). Returns the entries
 * set on the folder that let another account read it (`FolderReader`), for
 * the caller to say; none when this process already read the folder.
 */
export function assertPrivateFolder(
  dir: string,
  files: readonly string[] = [],
): readonly FolderReader[] {
  const key = resolve(dir);
  const named = files.map((f) => resolve(f));
  if (alreadyPrivate(key, named)) return [];
  const [reading] = read(
    [{ target: resolvedOnce(key), files: named, shownAs: key }],
    boundFromNow(),
  );
  const plan = planPrivacy(key, reading!);
  const fault = faultOf(plan);
  if (fault !== null) throw new PrivateFolderError(fault.code, dir, fault.reason);
  rememberPrivate(key, named);
  return 'readers' in plan ? plan.readers : [];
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
 * A folder to open (`makeFoldersPrivate`): its path, the secret files in it,
 * and whether Nodal may change it (`change`, the default: created when
 * missing, then made private) or only reads it (`check`: the folder of a
 * config kept elsewhere is the person's; its secret files still receive their
 * list).
 */
export interface FolderToOpen {
  readonly dir: string;
  readonly files?: readonly string[];
  readonly folder?: 'change' | 'check';
}

/** A folder as planned: its name, as the tools are given it, how it reads, how it may be changed. */
export interface FolderToPlan {
  readonly dir: string;
  readonly target?: string;
  readonly reading: Reading;
  readonly folder?: 'change' | 'check';
}

/** What an opening of several folders does: the plan of each, or the first refusal. */
export type FoldersPlan =
  | { readonly refuse: string; readonly code: PrivateFolderRefusalCode; readonly dir: string }
  | {
      readonly plans: readonly {
        readonly dir: string;
        readonly plan: Exclude<PrivacyPlan, { refuse: string }>;
      }[];
      /** Every call, folder after folder, in the order given. */
      readonly icacls: readonly (readonly string[])[];
      readonly readers: readonly FolderReader[];
    };

/**
 * Plan the opening of several folders read together (`planPrivacy` for each,
 * in the order given). The first folder that refuses refuses the whole,
 * before anything is written to any of them, naming that folder. Pure.
 */
export function planFoldersPrivacy(folders: readonly FolderToPlan[]): FoldersPlan {
  const plans: { dir: string; plan: Exclude<PrivacyPlan, { refuse: string }> }[] = [];
  for (const f of folders) {
    const plan = planPrivacy(f.dir, f.reading, f.target ?? f.dir, f.folder ?? 'change');
    if ('refuse' in plan) return { refuse: plan.refuse, code: plan.code, dir: f.dir };
    plans.push({ dir: f.dir, plan });
  }
  return {
    plans,
    icacls: plans.flatMap(({ plan }) => plan.icacls),
    readers: plans.flatMap(({ plan }) => plan.readers),
  };
}

/**
 * Create `dir` if needed and make it, and those of `files` that are there,
 * private to the account running Nodal: `makeFoldersPrivate` for one folder.
 */
export function makeFolderPrivate(
  dir: string,
  files: readonly string[] = [],
  folder: 'change' | 'check' = 'change',
): FolderPrivacy {
  return makeFoldersPrivate([{ dir, files, folder }]);
}

/**
 * Open several folders at once, each with its secret files: one reading for
 * all of them (one PowerShell call on Windows, whatever their number), one
 * plan each, the writes folder after folder, and one reading again of those
 * that changed. Returns what was changed, with what there was (none when
 * everything already was: the common case, read only), and the entries set on
 * a folder that let another account read it, left as they are, for the
 * caller to say (`FolderReader`). A folder this process already read is not
 * read again: both are empty when all of them were.
 *
 * Reads first, owners and lists. Something that belongs to another account,
 * and a folder whose own entries let another account do more than read it,
 * are refused, and NOTHING is changed, in any of the folders: Nodal does not
 * take a folder away from an account that may need it (a service, a container
 * user), nor undo what someone set (`folderNeed`). Otherwise the permissions
 * are written (`writePlan`) and read again: private, or a refusal naming the
 * folder, with what was being changed in it.
 * Throws `PrivateFolderError` when one cannot be made private (another owner,
 * entries set on the folder, a disk that keeps no per-user permissions, a
 * tool past its bound).
 */
export function makeFoldersPrivate(folders: readonly FolderToOpen[]): FolderPrivacy {
  const wanted = folders.map((f) => ({
    named: f.dir,
    key: resolve(f.dir),
    files: (f.files ?? []).map((x) => resolve(x)),
    folder: f.folder ?? 'change',
  }));
  for (const w of wanted) {
    if (w.folder === 'change') mkdirSync(w.key, { recursive: true, mode: 0o700 });
  }
  const todo = wanted
    .filter((w) => !alreadyPrivate(w.key, w.files))
    .map((w) => ({ ...w, target: resolvedOnce(w.key) }));
  if (todo.length === 0) return { changes: [], readers: [] };
  const toRead = (w: (typeof todo)[number]): ToRead => ({
    target: w.target,
    files: w.files,
    shownAs: w.key,
  });
  const before = read(todo.map(toRead), boundFromNow());
  const planned = planFoldersPrivacy(
    todo.map((w, i) => ({ dir: w.key, target: w.target, reading: before[i]!, folder: w.folder })),
  );
  if ('refuse' in planned) {
    const w = todo.find((t) => t.key === planned.dir);
    throw new PrivateFolderError(
      planned.code,
      w?.named ?? planned.dir,
      `${planned.refuse}; nothing was changed`,
    );
  }
  const changing = todo
    .map((w, i) => ({ ...w, before: before[i]!, plan: planned.plans[i]!.plan }))
    .filter((w) => w.plan.change.length > 0);
  if (changing.length > 0) {
    // From here on, a refusal may come after some paths were changed: every
    // one, whether a write failed, the reading after failed, or it found a
    // folder still not private, names each folder written so far, with its
    // paths and what they were (`unfinishedChange`, the one place that says it).
    const deadline = boundFromNow();
    let written = 0;
    const unfinished = (): string =>
      unfinishedChange(
        changing
          .slice(0, written)
          .map((w) => ({ dir: w.key, before: w.before, change: w.plan.change })),
      );
    for (const w of changing) {
      written += 1;
      try {
        writePlan(w.key, w.target, w.plan, deadline);
      } catch (err) {
        // A tool past its bound, a tool that failed (icacls.exe, or chmod on
        // POSIX): Nodal could not set the permissions, which says nothing of the
        // folder. Only the reading after the write judges the folder.
        if (err instanceof PrivateFolderError) {
          throw new PrivateFolderError(
            err.code,
            w.named,
            `${err.reason}. ${unfinished()}`,
            'setting',
          );
        }
        throw new PrivateFolderError(
          'PRIVATE_FOLDER_TOOL_FAILED',
          w.named,
          `${w.plan.why}; setting its permissions failed: ${toolOutput(err)}. ${unfinished()}`,
          'setting',
        );
      }
    }
    let after: Reading[];
    try {
      after = read(changing.map(toRead), deadline);
    } catch (err) {
      if (err instanceof PrivateFolderError) {
        throw new PrivateFolderError(
          err.code,
          err.folder,
          `${err.reason}. ${unfinished()}`,
          'setting',
        );
      }
      throw err;
    }
    const changes: PrivacyChange[] = [];
    changing.forEach((w, i) => {
      const now = after[i]!;
      const fault = faultOf(planPrivacy(w.key, now, w.target, w.folder));
      // The reading after says the cause it reads, with its code and so its
      // remedy: what is left to change (a disk that keeps no per-user
      // permissions) is PRIVATE_FOLDER_NOT_PRIVATE (`faultOf`); another owner,
      // or an entry set since, is said as such.
      if (fault !== null) {
        throw new PrivateFolderError(
          fault.code,
          w.named,
          `${fault.reason}, read again after Nodal set the permissions. ${unfinished()}`,
          'setting',
        );
      }
      for (const path of w.plan.change) {
        const was = path === w.key ? w.before.folder : w.before.files.get(path);
        const is = path === w.key ? now.folder : now.files.get(path);
        changes.push({ path, before: was ? shown(was) : '?', after: is ? shown(is) : '?' });
      }
    });
    for (const w of todo) rememberPrivate(w.key, w.files);
    return { changes, readers: planned.readers };
  }
  for (const w of todo) rememberPrivate(w.key, w.files);
  return { changes: [], readers: planned.readers };
}

/**
 * Give the NEW secret file `path`, just created by this process, its own
 * list, BEFORE its first byte: the account, SYSTEM and Administrators, full
 * control, nothing inherited (`ownListCalls`). Windows only: on POSIX the file
 * is created 0600.
 *
 * The caller holds the file open with share mode 0 (state-files.ts,
 * `writeNewFile`): a file created in a folder inherits what the folder hands
 * down, a read entry someone set on the folder included, and a handle opened
 * in that instant keeps reading whatever is written later (measured on CI
 * Windows: the list set afterwards does not take back an open handle). Held
 * exclusively, the file cannot be opened by anyone else until it is closed,
 * and icacls.exe sets its list all the same (measured).
 *
 * The list is NOT read again: the two calls are judged by their exit codes.
 * The folder was read before (once per process), so a disk that keeps no
 * per-user permissions never gets here. What is not seen: a file system that
 * would answer 0 without applying the list. No such case was measured; the
 * proof with a second account (second-account.test.ts) would read a byte.
 *
 * Throws `PrivateFolderError`, phase `setting`, naming the folder: a tool that
 * failed or ran past its bound. Nothing secret has been written then.
 *
 * Cost (measured, CI Windows, run 50450365196): 39 ms per secret write in
 * all (median), of which the two calls take 32 ms.
 */
export function protectNewSecretFile(path: string): void {
  if (!HOST_IS_WINDOWS) return;
  const folder = win32.dirname(path);
  const deadline = boundFromNow();
  try {
    const sid = account_.sid ?? accountSid(folder, deadline);
    const icacls = systemToolPath('icacls.exe');
    for (const args of ownListCalls(path, sid)) {
      runTool(
        folder,
        icacls,
        args,
        process.env,
        'setting the permissions of a new secret file',
        deadline,
      );
    }
  } catch (err) {
    if (err instanceof PrivateFolderError && err.phase !== 'setting') {
      throw new PrivateFolderError(err.code, err.folder, err.reason, 'setting');
    }
    throw err;
  }
}

/** The account running this process, read by whoami.exe. */
function accountSid(folder: string, deadline: number): string {
  const out = runTool(
    folder,
    systemToolPath('whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    process.env,
    'reading the account',
    deadline,
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim())?.[1];
  if (sid === undefined) {
    throw new PrivateFolderError(
      'PRIVATE_FOLDER_TOOL_FAILED',
      folder,
      `whoami.exe answered: ${out.trim() || 'nothing'}`,
    );
  }
  account_.sid = sid;
  return sid;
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
function unfinishedChange(
  folders: readonly {
    readonly dir: string;
    readonly before: Reading;
    readonly change: readonly string[];
  }[],
): string {
  const list = folders.flatMap(({ dir, before, change }) =>
    change.map((path) => {
      const was = path === dir ? before.folder : before.files.get(path);
      return `${path} (they were: ${was ? shown(was) : 'not read'})`;
    }),
  );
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
