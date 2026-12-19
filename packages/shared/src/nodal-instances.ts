// nodal-instances.ts — les instances de Nodal de CET utilisateur, sur cette machine.
//
// POURQUOI (18/10/2026, revue de #787). Avec NODALAI_HOME, plusieurs instances
// vivent côte à côte. Le bac à sable de chacune doit refuser à ses commandes
// confinées les données de TOUTES (secrets.key, config.json, pg-data, et les
// dossiers qu'une variable étroite envoie ailleurs) — pas seulement les siennes
// et celles de `~/.nodalai`. Une instance ne peut refuser que ce qu'elle
// connaît : il faut donc un endroit où chacune se déclare.
//
// LE REGISTRE. Un dossier à un endroit fixe, qui ne dépend d'AUCUNE variable de
// Nodal : `<dossier personnel>/.nodalai-instances/`. Un fichier par instance,
// nommé d'après son dossier : deux instances écrivent deux fichiers
// différents, sans verrou ni course. Deux processus de la MÊME instance écrivent
// le même : voir `registerNodalInstance`. `up` y inscrit son dossier et les chemins
// résolus de ses entrées (`NODAL_HOME_OVERRIDES`) ; `reset` retire le sien.
// Une entrée périmée (dossier effacé à la main) ne coûte rien : refuser un
// chemin absent est sans effet.
//
// Il ne contient que des CHEMINS, aucun secret. Un fichier illisible ou mal
// formé est une erreur nommée, jamais une entrée ignorée (invariant #4) : en
// ignorer une laisserait les secrets de cette instance lisibles.

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import {
  PRIVATE_FOLDER_ADVICE,
  PRIVATE_FOLDER_OWNER_ADVICE,
  PRIVATE_FILE_ENTRY_ADVICE,
  PrivateFolderError,
  describePrivacyChange,
  makeFoldersPrivate,
  type FolderReader,
  type FolderToOpen,
  type PrivacyChange,
} from './private-folder';
import { PRIVATE_FOLDER_ENTRIES_ADVICE, secretStateFiles } from './state-files';
import {
  NODAL_HOME_FOLDER_NAMES,
  NODAL_HOME_OVERRIDES,
  type NodalHomeEntry,
  type NodalHomeFolder,
  ensureNodalHome,
  nodalHome,
  nodalHomeEntry,
  nodalHomeFolderPath,
} from './nodal-home';
import { placeThenJudge } from './place-then-judge';

/** Le nom du dossier du registre, sous le dossier personnel de l'utilisateur. */
const REGISTRY_DIR_NAME = '.nodalai-instances';

type Env = Readonly<Record<string, string | undefined>>;

const pathFor = (platform: NodeJS.Platform): typeof posix => (platform === 'win32' ? win32 : posix);

/** Un fichier du registre illisible ou mal formé. */
export class NodalInstancesError extends Error {
  readonly code = 'NODALAI_INSTANCES_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'NodalInstancesError';
  }
}

const AbsolutePath = z.string().min(1);

const RecordSchema = z
  .object({
    home: AbsolutePath,
    // Les clés de NODAL_HOME_OVERRIDES ; `satisfies` plus bas fait rougir le
    // typecheck si la table gagne une entrée que ce schéma ignore.
    entries: z
      .object({
        'config.json': AbsolutePath,
        workspaces: AbsolutePath,
        checkpoints: AbsolutePath,
        sandbox: AbsolutePath,
        'tool-cache': AbsolutePath,
      } satisfies Record<NodalHomeEntry, typeof AbsolutePath>)
      .strict(),
    registeredAt: z.string(),
  })
  .strict();

/** Ce qu'une instance déclare : son dossier, et où sont réellement ses entrées. */
export type NodalInstanceRecord = z.infer<typeof RecordSchema>;

/** Le dossier du registre. */
export function nodalInstancesDir(
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return pathFor(platform).join(userHome, REGISTRY_DIR_NAME);
}

/** L'instance que ces variables désignent, entrées résolues. */
export function nodalInstanceRecord(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  now: Date = new Date(),
): NodalInstanceRecord {
  const entries = {} as Record<NodalHomeEntry, string>;
  for (const name of Object.keys(NODAL_HOME_OVERRIDES) as NodalHomeEntry[]) {
    entries[name] = nodalHomeEntry(name, env, userHome, platform);
  }
  return { home: nodalHome(env, userHome, platform), entries, registeredAt: now.toISOString() };
}

function recordFile(home: string, userHome: string, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  const key = platform === 'win32' ? p.resolve(home).toLowerCase() : p.resolve(home);
  const id = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return p.join(nodalInstancesDir(userHome, platform), `${id}.json`);
}

/**
 * Inscrit l'instance de ces variables (remplace son entrée si elle existe).
 * Écrit à côté puis renomme : un lecteur ne voit jamais un fichier à moitié
 * écrit. Rend le chemin du fichier.
 */
export function registerNodalInstance(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  now: Date = new Date(),
): string {
  const record = nodalInstanceRecord(env, userHome, platform, now);
  const file = recordFile(record.home, userHome, platform);
  const tmp = `${file}.${process.pid}.tmp`;
  const writeThenRename = (): void => {
    try {
      mkdirSync(nodalInstancesDir(userHome, platform), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      // Nettoyage seulement : sous Linux, `force` n'avale pas ENOTDIR quand un
      // FICHIER occupe la place du dossier, et c'est l'erreur d'origine qui compte.
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* rien à nettoyer */
      }
      throw err;
    }
  };
  try {
    // Deux processus de la MÊME instance s'inscrivent au même moment (deux
    // `up` lancés ensemble, mesuré sur la PR #1251) : sous Windows, renommer
    // sur un fichier qu'un autre renommage est en train de remplacer échoue
    // (EPERM). Ce que cette fonction promet, c'est que le registre porte
    // l'entrée de cette instance : elle se juge sur le fichier relu. Une entrée
    // absente ou différente reste une erreur.
    placeThenJudge(writeThenRename, () => holdsEntry(file, record));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new NodalInstancesError(
      `Cannot register this instance in ${nodalInstancesDir(userHome, platform)} (${why}). ` +
        'Without it, the sandbox of another Nodal instance on this machine cannot refuse ' +
        'its commands access to this one’s secrets.',
    );
  }
  return file;
}

/** Le fichier porte-t-il ce dossier et ces entrées ? (`registeredAt` n'est qu'informatif.) */
function holdsEntry(file: string, record: NodalInstanceRecord): boolean {
  try {
    const there = RecordSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    return (
      there.home === record.home &&
      (Object.keys(record.entries) as NodalHomeEntry[]).every(
        (k) => there.entries[k] === record.entries[k],
      )
    );
  } catch {
    return false;
  }
}

/**
 * OUVRIR le dossier d'une instance : l'inscrire au registre, PUIS le créer,
 * PUIS le rendre privé. C'est l'unique porte par laquelle un processus
 * commence à écrire dans un dossier de Nodal — le CLI (`ensureConfigDir`), le
 * runner au démarrage (`server.ts`), le tableau de bord au démarrage
 * (`instrumentation-node.ts`), la clé maîtresse avant d'être écrite
 * (`@nodal-agents/secrets`). Une instance démarrée sans `up` (runner seul,
 * outil de test, `up` mort en route) est donc connue des autres AVANT que la
 * moindre donnée existe. L'inscription d'abord : un dossier qui ne peut pas
 * être créé laisse une entrée périmée, sans effet ; l'ordre inverse laisserait
 * des secrets non déclarés.
 *
 * PRIVÉ (private-folder.ts), à chaque ouverture, en UNE lecture : le dossier,
 * les dossiers du registre qui y sont (`NODAL_HOME_FOLDERS`, chacun avec sa
 * propre liste ; ceux que `create` nomme et qui manquent sont créés APRÈS que
 * le dossier a été lu et accepté, puis lus à leur tour), et les fichiers
 * porteurs de secret déjà là (`secretStateFiles`), qui reçoivent leur propre
 * liste s'ils ne l'ont pas (une installation 0.9.11 : ils héritaient de leur
 * dossier). Ce qui ne peut pas l'être (un dossier ou un fichier d'un autre
 * compte, une entrée posée sur le dossier qui laisse un autre compte faire plus
 * que lire, un disque sans droits par utilisateur, un outil au-delà de sa
 * borne) LÈVE `NodalHomeNotPrivateError` : ce qui démarre Nodal s'arrête là,
 * avant d'avoir rien démarré ni écrit. Un dossier de la config hors du dossier
 * de Nodal (NODALAI_CONFIG_PATH) est lu, jamais changé ; ses fichiers secrets
 * reçoivent leur liste. Ce qui a été changé est rendu, et dit une fois ici ;
 * une entrée de lecture posée sur un dossier aussi.
 */
export function openNodalHome(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  opts: OpenNodalHomeOptions = {},
): OpenedNodalHome {
  registerNodalInstance(env, userHome, platform);
  return makeNodalHomePrivate(env, userHome, platform, opts);
}

/** How an opening of the Nodal folder treats the folders of its registry (`NODAL_HOME_FOLDERS`). */
export interface OpenNodalHomeOptions {
  /**
   * Those to create when they are missing (`nodalHomeFolder`, and the CLI
   * under its start lock for the database, the logs and the process record),
   * once the folder has been read and accepted, then read them: nothing is
   * created in a folder Nodal refuses. With or without it, those that are
   * there are read and opened with the folder, in the same reading.
   */
  readonly create?: readonly NodalHomeFolder[];
}

/**
 * Le dossier de Nodal créé et rendu PRIVÉ, sans l'inscrire : la moitié
 * d'`openNodalHome` qui n'écrit rien d'autre que des droits, et la seule chose
 * faite avant le verrou de démarrage du CLI (apps/cli/src/lib/start-lock.ts).
 * Rien de ce qui est DANS le dossier n'est lu tant qu'on ne le sait pas privé :
 * un verrou trouvé dans un dossier que d'autres comptes peuvent écrire serait
 * une donnée écrite par quelqu'un d'autre, et la personne lirait
 * `START_LOCK_HELD` au lieu de la vraie cause (revue de #1217). Deux démarrages
 * qui posent les mêmes droits en même temps arrivent au même résultat.
 * Mêmes refus qu'`openNodalHome`, même lecture unique par processus.
 */
export function makeNodalHomePrivate(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  opts: OpenNodalHomeOptions = {},
): OpenedNodalHome {
  const dir = ensureNodalHome(nodalHome(env, userHome, platform));
  const p = pathFor(platform);
  const home = p.resolve(dir);
  const byFolder = new Map<string, string[]>();
  for (const file of secretStateFiles(env, userHome, platform)) {
    const folder = p.resolve(p.dirname(file));
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), file]);
  }
  // The folders of its registry carry their own list: those that are in the
  // folder are read with it (a folder moved by its variable is elsewhere, the
  // person's, and not read). Those that are missing are created only once the
  // folder has been read and accepted (`create`): nothing is created in a
  // folder Nodal then refuses.
  const own = NODAL_HOME_FOLDER_NAMES.map((name) => p.join(home, name));
  const toCreate = new Set((opts.create ?? []).map((name) => p.join(home, name)));
  const folders: FolderToOpen[] = [
    { dir, files: byFolder.get(home) ?? [] },
    ...own.filter((folder) => existsSync(folder)).map((folder) => ({ dir: folder })),
    // The folder of a config kept elsewhere is the person's: read, never
    // changed. The secret files in it are Nodal's: given their own list.
    ...[...byFolder]
      .filter(([folder]) => folder !== home && existsSync(folder))
      .map(([folder, files]) => ({ dir: folder, files, folder: 'check' as const })),
  ];
  const madePrivate: PrivacyChange[] = [];
  const readableBy: FolderReader[] = [];
  try {
    // Read once per process: known already, this reads nothing.
    const opened = makeFoldersPrivate(folders);
    madePrivate.push(...opened.changes);
    readableBy.push(...opened.readers);
    const missing = own.filter((f) => toCreate.has(f) && !existsSync(f));
    if (missing.length > 0) {
      for (const folder of missing) mkdirSync(folder, { recursive: true, mode: 0o700 });
      // A folder created here had nothing to lose: what it took is not said.
      const created = makeFoldersPrivate(missing.map((folder) => ({ dir: folder })));
      readableBy.push(...created.readers);
    }
  } catch (err) {
    if (err instanceof PrivateFolderError) throw new NodalHomeNotPrivateError(err);
    throw err;
  }
  for (const change of madePrivate) console.warn(describePrivacyChange(change));
  for (const reader of readableBy) {
    if (own.includes(reader.folder)) {
      sayOnce(`${reader.who}\n${reader.folder}`, () => describeFolderReader(reader));
    } else {
      sayOnce(reader.who, () => describeHomeReader(reader, reader.folder === home));
    }
  }
  return { dir, madePrivate, readableBy };
}

/**
 * Ce qu'une ouverture a trouvé : le dossier, les droits qu'elle a dû changer, et
 * les entrées posées sur un dossier qui laissent un autre compte le lire
 * (laissées telles quelles, dites une fois par processus et par compte).
 */
export interface OpenedNodalHome {
  readonly dir: string;
  readonly madePrivate: readonly PrivacyChange[];
  readonly readableBy: readonly FolderReader[];
}

/**
 * LE chemin de création d'un dossier de premier niveau du dossier de Nodal
 * (#1295) : son chemin, le dossier créé s'il manque puis rendu privé par la
 * porte commune (`makeNodalHomePrivate`, le dossier de Nodal lu et accepté
 * d'abord), avec les mêmes refus que le démarrage (`NodalHomeNotPrivateError`).
 * Un dossier déjà là est rendu tel quel : chaque processus qui ouvre le dossier
 * de Nodal (le CLI, le runner, le tableau de bord) a lu, et réparé, ceux qui y
 * sont. Un dossier déplacé par sa variable est l'endroit de la personne : son
 * chemin est rendu, rien n'y est lu, créé ni changé.
 */
export function nodalHomeFolder(
  name: NodalHomeFolder,
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const { path, moved } = nodalHomeFolderPath(name, env, userHome, platform);
  if (moved || existsSync(path)) return path;
  makeNodalHomePrivate(env, userHome, platform, { create: [name] });
  return path;
}

/**
 * Ce qui a déjà été dit dans ce processus. Sur `globalThis`, comme les dossiers
 * déjà lus (private-folder.ts) : un module chargé deux fois dans un processus
 * ne le redit pas.
 */
const said: Set<string> = ((): Set<string> => {
  const slot = Symbol.for('nodal-agents.shared.said-folder-readers');
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return (g[slot] ??= new Set<string>());
})();

function sayOnce(key: string, text: () => string): void {
  if (said.has(key)) return;
  said.add(key);
  console.warn(text());
}

/** Une entrée de lecture posée sur un dossier, en une phrase. */
export function describeFolderReader(reader: FolderReader): string {
  return (
    `The folder ${reader.folder} can be read by ${reader.who}: an entry set on the folder ` +
    `itself lets them read it (${reader.entry}). Nodal leaves such entries as they are. ` +
    'To close the folder, remove that entry in its Properties, Security tab.'
  );
}

/**
 * La même, pour le dossier de Nodal (`isHome`) ou celui d'une config gardée
 * ailleurs : ce qui reste fermé à ce compte, et ce qui reste lisible. Dans le
 * dossier de Nodal, tout ce que Nodal y crée porte sa propre liste (les
 * fichiers secrets, les dossiers du registre, `NODAL_HOME_FOLDERS`) : ce qui
 * reste lisible est ce que Nodal n'y a pas créé (#1295).
 */
export function describeHomeReader(reader: FolderReader, isHome: boolean): string {
  const closed = isHome
    ? `Nodal's secret files and every folder Nodal creates in it (${NODAL_HOME_FOLDER_NAMES.join(', ')}) carry their own permissions and stay closed to ${reader.who}; what Nodal did not create in this folder can be read by them. `
    : `Nodal's secret files carry their own permissions and stay closed to ${reader.who}; everything else in the folder can be read by them. `;
  return (
    `The folder ${reader.folder} can be read by ${reader.who}: an entry set on the folder ` +
    `itself lets them read it (${reader.entry}). Nodal leaves such entries as they are. ` +
    closed +
    'To close the folder, remove that entry in its Properties, Security tab.'
  );
}

/** Test-only: forget what was said. */
export function _forgetSaidReadersForTests(): void {
  said.clear();
}

/**
 * Le dossier de Nodal ne peut pas être privé : ce qui démarre Nodal refuse de
 * démarrer. Le message porte le code, la raison, et quoi faire.
 */
export class NodalHomeNotPrivateError extends Error {
  readonly code: PrivateFolderError['code'];
  readonly folder: string;
  constructor(cause: PrivateFolderError) {
    super(
      `${cause.code}: ${cause.message}\n` +
        (cause.code === 'PRIVATE_FOLDER_NOT_PRIVATE'
          ? 'Nodal did not start: it does not run from a folder other accounts can open or change.\n' +
            PRIVATE_FOLDER_ADVICE
          : cause.code === 'PRIVATE_FOLDER_OTHER_OWNER'
            ? // Its owner follows a path that is moved: the disk advice would
              // repair nothing.
              'Nodal did not start: a path it keeps private belongs to another account.\n' +
              PRIVATE_FOLDER_OWNER_ADVICE
            : cause.code === 'PRIVATE_FOLDER_FILE_ENTRIES'
              ? // The entry is on a secret file: the folder is not the cause,
                // and another folder would start without that file.
                'Nodal did not start: one of its secret files carries an entry it cannot remove.\n' +
                PRIVATE_FILE_ENTRY_ADVICE
              : cause.code === 'PRIVATE_FOLDER_EXPLICIT_ENTRIES'
                ? // Entries someone set on the folder: Nodal does not remove them,
                  // and a disk is not the cause, so the disk advice is not said.
                  'Nodal did not start: it does not run from a folder other accounts can change.\n' +
                  PRIVATE_FOLDER_ENTRIES_ADVICE
                : // Nodal could not read or set the permissions: nothing is said of
                  // the folder, and moving it would change nothing.
                  (cause.phase === 'setting'
                    ? 'Nodal did not start: it does not run from a folder whose permissions it could not finish setting.\n'
                    : 'Nodal did not start: it does not run from a folder it could not check.\n') +
                  (cause.code === 'PRIVATE_FOLDER_TOOL_TIMEOUT'
                    ? 'Try again once the machine is less busy. '
                    : 'What the tool answered is quoted above. ') +
                  'If every start stops here, check that the tool named above starts and answers ' +
                  "in a terminal: Nodal reads and sets the folder's permissions with it."),
      { cause },
    );
    this.name = 'NodalHomeNotPrivateError';
    this.code = cause.code;
    this.folder = cause.folder;
  }
}

/** Retire l'entrée de l'instance de ces variables ; absente, rien à faire. */
export function unregisterNodalInstance(
  env: Env = process.env,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  rmSync(recordFile(nodalHome(env, userHome, platform), userHome, platform), { force: true });
}

/**
 * Toutes les instances inscrites. Pas de registre : aucune. Un fichier
 * illisible, mal formé, ou dont un chemin n'est pas absolu : erreur nommée.
 */
export function readNodalInstances(
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): NodalInstanceRecord[] {
  const p = pathFor(platform);
  const dir = nodalInstancesDir(userHome, platform);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new NodalInstancesError(`Cannot list ${dir}: ${(err as Error).message}`);
  }
  const out: NodalInstanceRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const file = p.join(dir, name);
    let record: NodalInstanceRecord;
    try {
      record = RecordSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new NodalInstancesError(
        `${file} is not a valid Nodal instance entry (${(err as Error).message}). ` +
          'Delete it, then run `nodal-agents up` again for that instance.',
      );
    }
    const paths = [record.home, ...Object.values(record.entries)];
    const relative = paths.find((x) => !p.isAbsolute(x));
    if (relative !== undefined) {
      throw new NodalInstancesError(`${file} holds a path that is not absolute: "${relative}".`);
    }
    out.push(record);
  }
  return out;
}
