// policy.ts — CE QU'UNE COMMANDE CONFINÉE PEUT ÉCRIRE, en un seul endroit (#628).
//
// L'étape 1 du bac à sable confine les ÉCRITURES des commandes qu'un agent
// lance (`run_command`, `run_skill_script`, les commandes de preuve de
// `declare_verification`). La lecture et le réseau restent ouverts.
//
// Une commande confinée peut écrire dans quatre sortes de dossiers, et nulle
// part ailleurs :
//
//   1. les dossiers du job : ses workspaces (partagé compris) et le dossier
//      attaché à la demande — l'APPELANT les donne (`writableRoots`), parce
//      que lui seul sait pour quel job il lance la commande. Aucun état global
//      ne les devine ;
//   2. un temporaire PAR CONTENEUR, donc par job. Sous Windows, MXC le fournit
//      lui-même : il remplace TEMP/TMP et LOCALAPPDATA par un profil
//      AppContainer jetable, quoi qu'on lui passe (mesuré le 14/10 : TEMP
//      passé = un dossier du workspace, TEMP vu = `…\Packages\sandbox.{GUID}\AC\Temp`) ;
//   3. les DOSSIERS PERMIS PAR DÉFAUT (`defaultAllowedFolders()`, décision
//      D3) : les caches d'outils de Nodal, désignés aux outils par variable
//      d'environnement (`toolCacheEnv()`) — sans eux, `npm install` repart
//      d'un cache vide à chaque commande sous MXC, et échoue avec un message
//      trompeur sous Landlock (essais #731 et #733) — et les magasins de
//      modèles et d'images que Nodal trouve sur la machine pour ComfyUI,
//      Ollama, Docker et Hugging Face. L'utilisateur règle cette liste par
//      espace (Réglages → Safety → Sandbox, #876) : il AJOUTE des dossiers et
//      RETIRE des dossiers détectés. Seuls ses gestes sont gardés ; la liste
//      appliquée est recomposée à chaque ouverture de conteneur — détectés −
//      retirés + ajoutés (`composeAllowedFolders`) —, si bien qu'un magasin
//      installé plus tard apparaît tout seul ;
//   4. rien d'autre.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import { defaultNodalHome, nodalHomeEntry } from '@nodal-agents/shared/nodal-home';
import { nodalInstanceRecord, readNodalInstances } from '@nodal-agents/shared/nodal-instances';
import { realPathOf } from '@nodal-agents/shared/real-path';
import type {
  BroadFolder,
  SandboxFolders,
  WorkspaceSandbox,
} from '@nodal-agents/shared/sandbox-settings';

/** Ce que l'appelant déclare pour UNE commande. */
export interface ConfinementPolicy {
  /**
   * Les dossiers du job où la commande peut écrire : ses workspaces et le
   * dossier attaché à la demande. Chemins absolus. Une liste VIDE est
   * permise et veut dire « nulle part hors du temporaire et des dossiers
   * permis par défaut » — jamais « partout ».
   */
  readonly writableRoots: readonly string[];
  /**
   * Le réglage du bac à sable de l'ESPACE pour lequel la commande tourne
   * (#876) : son interrupteur et ses gestes sur les dossiers permis. Une
   * fonction, appelée par le moteur à CHAQUE commande — jamais une valeur
   * gardée : couper ou rallumer prend effet à la commande suivante. Elle LÈVE
   * quand le réglage est illisible (`SANDBOX_SETTINGS_UNREADABLE`), et la
   * commande est alors refusée. Un lancement qui n'appartient à aucun espace
   * (une sonde d'interprète) passe `noWorkspaceSandbox`.
   */
  readonly workspace: WorkspaceSandboxReader;
}

/** Relit le réglage d'un espace (voir `ConfinementPolicy.workspace`). */
export type WorkspaceSandboxReader = () => Promise<WorkspaceSandbox>;

/**
 * Le réglage d'un lancement qui n'appartient à AUCUN espace — la sonde de
 * l'interprète Python, la restauration d'un instantané depuis le CLI : il n'a
 * pas d'interrupteur à lire, il suit donc la machine (confiné quand le bac à
 * sable est là) avec la liste détectée telle quelle.
 */
export const noWorkspaceSandbox: WorkspaceSandboxReader = () =>
  Promise.resolve({ enabled: true, folders: { added: [], removed: [] } });

/**
 * Le dossier des caches d'outils, propriété de Nodal. Surchargeable pour les
 * tests (même convention que NODALAI_WORKSPACES_ROOT) : une suite qui lance
 * `npm install` confiné ne doit jamais écrire dans le vrai dossier personnel.
 */
export function toolCacheRoot(): string {
  return nodalHomeEntry('tool-cache');
}

/**
 * Le dossier de DONNÉES de Nodal — `secrets.key` (la clé maîtresse des
 * identifiants stockés), `config.json` (workerSecret, mot de passe Postgres,
 * authSecret) et `pg-data`. C'est `~/.nodalai`, la convention du dépôt.
 *
 * Une commande confinée ne doit ni le LIRE ni le LISTER (#628, D1) : la
 * lecture reste ouverte à l'étape 1, et la sortie vers l'internet aussi, donc
 * un identifiant lu pourrait partir. On le REFUSE (`deniedPaths`).
 *
 * Ce qui reste accessible, et comment : les dossiers de travail et le cache
 * d'outils (donc le Node du courtier) sont des racines INSCRIPTIBLES — une
 * racine readwrite l'emporte sur un parent refusé (mesuré le 15/10). Les
 * scripts du bac à sable (`sandboxHostDir()`), sous ce dossier dans la
 * disposition par défaut, sont re-concédés en LECTURE par `hostRequest` :
 * sans cela le conteneur ne pourrait pas charger son hôte (mesuré). On ne
 * refuse que ce qui existe — un dossier absent n'est pas refusé.
 */
/**
 * Les points d'accès de NODAL lui-même qu'une commande confinée ne doit pas
 * joindre (#628, D2) : le runner, le web et le Postgres embarqué. Résolus de
 * la VRAIE configuration du runner (invariant #6), jamais en dur :
 *   - `PORT` : le port du runner (apps/cli/src/lib/env.ts) ;
 *   - `DATABASE_URL` : le port du Postgres embarqué ;
 *   - `WEB_PORT` : le port du tableau de bord (passé par le CLI).
 * Le proxy (proxy.ts) refuse ces ports sur les adresses locales ; tout le
 * reste — internet et les services tiers locaux — passe.
 */
/**
 * Les ports de Nodal n'ont pas pu être déterminés : on NE refuse jamais moins
 * en silence (#628, P2-3). Le backend en fait un statut indisponible codé.
 */
export class NodalPortsUnknown extends Error {
  readonly code = 'SANDBOX_NODAL_PORTS_UNKNOWN';
  constructor(reason: string) {
    super(reason);
    this.name = 'NodalPortsUnknown';
  }
}

/** Le port par défaut d'un schéma d'URL de base, quand l'URL n'en porte pas. */
const SCHEME_DEFAULT_PORT: Record<string, number> = {
  'postgres:': 5432,
  'postgresql:': 5432,
};

export function nodalDeniedEndpoints(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { port: number }[] {
  const ports = new Set<number>();
  const required = (name: string): number => {
    const v = env[name];
    const n = Number(v);
    if (!v || !Number.isInteger(n) || n < 1 || n > 65535) {
      throw new NodalPortsUnknown(`${name} is missing or not a port: ${JSON.stringify(v)}`);
    }
    return n;
  };
  ports.add(required('PORT'));
  ports.add(required('WEB_PORT'));
  // Postgres : le port de l'URL, ou le port par défaut du schéma — jamais
  // laissé tomber en silence (`Number('')` valait 0, filtré, et le port du
  // Postgres restait joignable).
  const dbUrl = env['DATABASE_URL'];
  if (!dbUrl) throw new NodalPortsUnknown('DATABASE_URL is missing');
  let u: URL;
  try {
    u = new URL(dbUrl);
  } catch {
    throw new NodalPortsUnknown('DATABASE_URL is not a URL');
  }
  const dbPort = u.port ? Number(u.port) : SCHEME_DEFAULT_PORT[u.protocol];
  if (!dbPort || !Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
    throw new NodalPortsUnknown(`DATABASE_URL has no port and no known default (${u.protocol})`);
  }
  ports.add(dbPort);
  return [...ports].map((port) => ({ port }));
}

/**
 * Ce qu'un conteneur ne peut ni lire ni lister sous le dossier de données de
 * Nodal — décision D1 : « refuser la LECTURE du dossier de données, sauf les
 * workspaces ».
 *
 * QUELLES INSTANCES (NODALAI_HOME). TOUTES celles de cet utilisateur : CETTE
 * instance (calculée depuis son environnement, inscrite ou non), le dossier par
 * défaut `~/.nodalai` (le seul connu d'avance, qui peut tourner une version
 * d'avant le registre), et chaque instance du registre (`readNodalInstances`,
 * packages/shared/src/nodal-instances.ts — `up` y inscrit la sienne). Une
 * commande confinée de l'une ne lit la clé maîtresse, la configuration ni la
 * base d'AUCUNE. Une entrée périmée ne coûte rien : un chemin absent n'est pas
 * refusé. Un registre illisible fait échouer l'ouverture du conteneur, nommé.
 *
 * LES DOSSIERS DÉPLACÉS. Une entrée qu'une variable étroite envoie HORS de son
 * dossier (`NODALAI_CONFIG_PATH`, `NODALAI_CHECKPOINTS_ROOT`…) est traitée
 * comme un enfant de tête : permise si un chemin à atteindre est elle ou passe
 * par elle, refusée ENTIÈRE sinon. Une entrée restée dans son dossier relève de
 * la règle des enfants ci-dessous.
 *
 * UNE LISTE D'AUTORISATION INVERSÉE, calculée À CHAQUE ouverture de conteneur :
 * CHAQUE enfant du dossier est refusé, sauf ceux qui mènent à un chemin que ce
 * conteneur doit atteindre (`mustReach` : ses dossiers inscriptibles et
 * lisibles — workspaces, cache d'outils, magasin des checkpoints pour le
 * conteneur des checkpoints — et les scripts du bac à sable). Un nouveau
 * fichier sensible est donc refusé sans changer de code.
 *
 * On refuse les ENFANTS, pas le dossier lui-même (mesuré le 16/10) : MXC
 * refuse le `stat` d'un dossier refusé, et git fait un `stat` de chaque
 * composant du chemin quand il crée un dossier (une ref, `.git/HEAD`) — `git
 * init`, `commit` et `branch` échouaient dans un workspace sous `~/.nodalai`.
 * Refuser les enfants garde leur CONTENU illisible (`secrets.key`,
 * `config.json`, `pg-data`) ; seuls leurs NOMS apparaissent dans le listage du
 * dossier (accepté, 16/10).
 *
 * Limite nommée (`DATA_DIR_LIMIT`) : un enfant créé PENDANT qu'un conteneur
 * tourne n'est refusé qu'à l'ouverture suivante.
 *
 * UNE SEULE RÈGLE entre « le conteneur doit atteindre X » et « D est une donnée
 * d'une instance » — D étant un enfant d'un dossier de Nodal, ou une entrée
 * déplacée hors de son dossier (revue de #787, passe 2) :
 *
 *   X est D, ou X est SOUS D          → D ouvert (le conteneur y travaille :
 *                                        le magasin des checkpoints, un cache,
 *                                        le dossier de workspaces)
 *   X CONTIENT D, ou sans rapport     → D refusé (une donnée d'instance sous
 *                                        un dossier de travail reste fermée)
 *   X EST un dossier de Nodal         → REFUS de l'ouverture, nommé
 *                                        (`NodalHomeReachError`)
 *
 * Le dernier cas est le seul où les deux promesses ne tiennent pas ensemble :
 * travailler DANS un dossier de Nodal, c'est y lire ses enfants, donc sa clé
 * maîtresse et sa configuration ; refuser ses enfants, c'est casser le job en
 * silence. On ne choisit ni l'un ni l'autre : on refuse d'ouvrir, en le disant.
 */
export function sandboxDeniedPaths(
  mustReach: readonly string[],
  machine: MachineView = thisMachine(),
): string[] {
  const { homes, moved } = nodalDataLocations(machine);
  for (const home of homes.values()) {
    if (!existsSync(home)) continue;
    const reach = mustReach.find((r) => pathKey(r) === pathKey(home));
    if (reach !== undefined) throw new NodalHomeReachError(reach);
  }
  const denied = [
    ...[...homes.values()].flatMap((home) => deniedChildrenOf(home, mustReach)),
    ...[...moved.values()].flatMap((entry) => deniedMovedEntry(entry, mustReach)),
  ];
  // Sans doublon : deux dossiers qui résolvent au même (une jonction) donnent les mêmes refus.
  return [...new Set(denied)];
}

/**
 * OÙ VIVENT LES DONNÉES DE NODAL sur cette machine : le dossier de chaque
 * instance de cet utilisateur (CETTE instance, `~/.nodalai`, chaque instance
 * inscrite) et les entrées qu'une variable étroite a envoyées HORS de leur
 * dossier. La seule énumération du dépôt : le refus de lecture
 * (`sandboxDeniedPaths`), le refus d'un dossier permis (`allowedFolderRefusal`)
 * et l'écran (`nodalDataFolders`) la lisent tous les trois. Un registre
 * illisible lève, nommé.
 */
function nodalDataLocations(machine: MachineView): {
  homes: Map<string, string>;
  moved: Map<string, string>;
} {
  const current = nodalInstanceRecord(machine.env, machine.home, machine.platform);
  const instances = [
    { home: current.home, moved: Object.values(current.entries) },
    { home: defaultNodalHome(machine.home, machine.platform), moved: [] },
    ...readNodalInstances(machine.home, machine.platform).map((r) => ({
      home: r.home,
      moved: Object.values(r.entries),
    })),
  ];
  const homes = new Map<string, string>();
  const moved = new Map<string, string>();
  for (const i of instances) {
    homes.set(keyOn(i.home, machine.platform), i.home);
    for (const entry of i.moved) {
      if (!withinOn(entry, i.home, machine.platform)) {
        moved.set(keyOn(entry, machine.platform), entry);
      }
    }
  }
  return { homes, moved };
}

/**
 * Les dossiers de données de Nodal qu'une commande confinée ne peut pas lire,
 * tels qu'ils existent sur cette machine — ce que l'écran du bac à sable
 * montre sous « Read refused ». Chemins réels, sans doublon.
 */
export function nodalDataFolders(machine: MachineView = thisMachine()): string[] {
  const { homes, moved } = nodalDataLocations(machine);
  const out = new Set<string>();
  for (const p of [...homes.values(), ...moved.values()]) {
    if (existsSync(p)) out.add(real(p));
  }
  return [...out];
}

/**
 * Un chemin que le conteneur doit atteindre est le dossier d'une instance de
 * Nodal (NODALAI_HOME, `~/.nodalai`, ou une instance inscrite). Y travailler
 * exposerait sa clé maîtresse et sa configuration ; en refuser le contenu
 * casserait le job. L'ouverture est refusée.
 *
 * Le même refus vaut pour un dossier que l'utilisateur voudrait PERMETTRE
 * (#876) quand ce dossier est un dossier de données de Nodal ou se trouve
 * DESSOUS (`within` = le dossier de données qui le contient) : une commande
 * pourrait y écrire, donc y planter ce que Nodal relit. `allowedFolderRefusal`
 * le rend, et l'ouverture le lève si un tel dossier est dans le réglage.
 */
export class NodalHomeReachError extends Error {
  readonly code = 'SANDBOX_REACH_IS_NODAL_HOME';
  constructor(
    readonly path: string,
    readonly within: string = path,
  ) {
    super(
      (pathKey(path) === pathKey(within)
        ? `SANDBOX_REACH_IS_NODAL_HOME: ${path} is the home folder of a Nodal instance. `
        : `SANDBOX_REACH_IS_NODAL_HOME: ${path} is inside ${within}, the data of a Nodal instance. `) +
        'A confined command cannot work in it without reading that instance’s secrets. ' +
        'Point the workspace at a folder of its own, or move that instance (NODALAI_HOME).',
    );
    this.name = 'NodalHomeReachError';
  }
}

/**
 * Un dossier que l'utilisateur veut PERMETTRE à ses commandes (#876) est-il
 * refusé ? Oui quand il EST un dossier de données de Nodal (une instance, ou
 * une entrée déplacée) ou se trouve DESSOUS — ce qui comprend le cache
 * d'outils et les workspaces, déjà accessibles par leur propre chemin. La
 * règle est celle de `sandboxDeniedPaths`, sur la même énumération : l'écran
 * qui refuse l'ajout et l'ouverture qui refuse le réglage disent la même
 * chose. Rend `null` quand le dossier peut être permis.
 */
export function allowedFolderRefusal(
  path: string,
  machine: MachineView = thisMachine(),
): NodalHomeReachError | null {
  const { homes, moved } = nodalDataLocations(machine);
  for (const data of [...homes.values(), ...moved.values()]) {
    if (withinOn(path, data, machine.platform)) return new NodalHomeReachError(path, data);
  }
  return null;
}

/**
 * Un dossier dont la permission ouvre plus que lui-même (#876), décidé par ce
 * qu'il CONTIENT, jamais par égalité avec une liste : il est ou contient une
 * racine de volume, le dossier personnel, ou un dossier de données de Nodal
 * (la même énumération que les refus, `nodalDataLocations`). L'écran demande
 * alors une confirmation qui nomme la conséquence. Un dossier qui EST des
 * données de Nodal ou se trouve DEDANS n'arrive pas ici : il est refusé
 * (`allowedFolderRefusal`). `null` : le dossier n'ouvre que lui-même.
 *
 * Les chemins sont lus avec ceux du système de `machine` : une vue Windows
 * se juge en chemins Windows, sur n'importe quelle machine.
 */
export function broadFolder(
  path: string,
  machine: MachineView = thisMachine(),
): BroadFolder | null {
  const { homes, moved } = nodalDataLocations(machine);
  const nodalData = [...homes.values(), ...moved.values()].filter((data) =>
    withinOn(data, path, machine.platform),
  );
  const abs = absOn(path, machine.platform);
  if (pathOf(machine.platform).dirname(abs) === abs) return { kind: 'volume-root', nodalData };
  if (keyOn(path, machine.platform) === keyOn(machine.home, machine.platform)) {
    return { kind: 'home', nodalData };
  }
  if (withinOn(machine.home, path, machine.platform)) return { kind: 'holds-home', nodalData };
  if (nodalData.length > 0) return { kind: 'holds-nodal-data', nodalData };
  return null;
}

/**
 * Le chemin réel, qu'il existe ou non : celui de son ancêtre existant le plus
 * proche, suivi du reste (`@nodal-agents/shared/real-path`). Deux écritures
 * d'un même dossier (un nom court Windows, une jonction, un lien dans un
 * ancêtre) ont ainsi la même clé, que le dossier existe déjà ou pas encore.
 */
function real(path: string): string {
  return realPathOf(resolve(path));
}

function pathOf(platform: NodeJS.Platform): typeof posix {
  return platform === 'win32' ? win32 : posix;
}

/**
 * Un chemin absolu sur le système `platform` : réel quand c'est celui de ce
 * processus (les jonctions et liens suivis), résolu avec les règles de ce
 * système sinon.
 */
function absOn(path: string, platform: NodeJS.Platform): string {
  return platform === process.platform ? real(path) : pathOf(platform).resolve(path);
}

/** La clé de comparaison d'un chemin sur `platform` : absolue, casse repliée sous Windows. */
function keyOn(path: string, platform: NodeJS.Platform): string {
  const r = absOn(path, platform);
  return platform === 'win32' ? r.toLowerCase() : r;
}

/** `child` est `parent` ou descend de lui, sur le système `platform`. */
function withinOn(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = keyOn(child, platform);
  const p = keyOn(parent, platform);
  const s = pathOf(platform).sep;
  return c === p || c.startsWith(p.endsWith(s) ? p : p + s);
}

function pathKey(path: string): string {
  return keyOn(path, process.platform);
}

/** `child` est `parent` ou descend de lui (chemins réels, casse repliée sous Windows). */
function isWithin(child: string, parent: string): boolean {
  return withinOn(child, parent, process.platform);
}

/**
 * Une entrée déplacée hors de son dossier : permise si un chemin à atteindre
 * est elle ou passe par elle, refusée entière sinon. Absente : rien à refuser.
 */
function deniedMovedEntry(entry: string, mustReach: readonly string[]): string[] {
  if (!existsSync(entry)) return [];
  if (mustReach.some((reach) => isWithin(reach, entry))) return [];
  return [real(entry)];
}

/** Les enfants d'UN dossier de données à refuser, sauf ceux que `mustReach` traverse. */
function deniedChildrenOf(dataDir: string, mustReach: readonly string[]): string[] {
  if (!existsSync(dataDir)) return [];
  const data = real(dataDir);
  const cmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const base = cmp(data.endsWith(sep) ? data : data + sep);
  // Les enfants de tête qu'un chemin à atteindre traverse.
  const needed = new Set<string>();
  for (const raw of mustReach) {
    // Un chemin pas encore créé a lui aussi sa forme réelle : celle de son ancêtre.
    const reach = real(raw);
    const r = cmp(reach);
    if (!r.startsWith(base)) continue;
    const seg = reach.slice(base.length).split(/[\\/]/)[0];
    if (seg) needed.add(cmp(seg));
  }
  let children: string[];
  try {
    children = readdirSync(data);
  } catch {
    // Illisible pour Nodal lui-même : on refuse le dossier entier plutôt que
    // de laisser un enfant inconnu ouvert (invariant #4 : jamais moins).
    return [data];
  }
  return children.filter((c) => !needed.has(cmp(c))).map((c) => join(data, c));
}

/**
 * LA liste des variables qui désignent un cache d'outil, et le sous-dossier
 * de `toolCacheRoot()` où chacune pointe. Un seul endroit, documenté ici :
 *
 *   - `npm_config_cache` : le cache de npm (et de npx). Sans lui, npm écrit
 *     dans `%LOCALAPPDATA%\npm-cache` ou `~/.npm`, hors des dossiers permis ;
 *   - `npm_config_store_dir`, `npm_config_cache_dir` : le magasin et le cache
 *     de métadonnées de pnpm, qui lit la configuration npm par environnement ;
 *   - `YARN_CACHE_FOLDER` : le cache de yarn 1 ;
 *   - `PIP_CACHE_DIR` : le cache de pip ;
 *   - `UV_CACHE_DIR` : le cache de uv.
 *
 * Posées pour TOUTE commande, confinée ou non : une commande ne change pas
 * de cache selon que le bac à sable est disponible. Un outil absent de cette
 * liste écrit où il veut, et sous confinement ce sera refusé : c'est le
 * signal pour l'ajouter ici, jamais pour élargir les dossiers permis.
 */
export const TOOL_CACHE_VARIABLES: Readonly<Record<string, string>> = {
  npm_config_cache: 'npm',
  npm_config_store_dir: 'pnpm-store',
  npm_config_cache_dir: 'pnpm-cache',
  YARN_CACHE_FOLDER: 'yarn',
  PIP_CACHE_DIR: 'pip',
  UV_CACHE_DIR: 'uv',
};

/** Les variables de cache, chacune vers son dossier, créés au besoin. */
export function toolCacheEnv(): Record<string, string> {
  const root = toolCacheRoot();
  const env: Record<string, string> = {};
  for (const [name, sub] of Object.entries(TOOL_CACHE_VARIABLES)) {
    const dir = join(root, sub);
    mkdirSync(dir, { recursive: true });
    env[name] = dir;
  }
  return env;
}

/**
 * Les dossiers réellement inscriptibles d'une commande, prêts pour un backend :
 * absolus, avec leur chemin RÉSOLU à côté quand il diffère (un workspace qui
 * est une jonction vers un autre disque ne s'écrit qu'à travers sa cible —
 * mesure 1i de l'essai MXC : une jonction préexistante vers un dossier non
 * permis ne laisse pas passer l'écriture), sans doublon. Les dossiers permis
 * sont ajoutés ici, pour tous les appelants : la liste composée de l'espace
 * (`composeAllowedFolders` — détectés − retirés + ajoutés).
 *
 * Un dossier AJOUTÉ qui n'existe plus est ignoré, sans casser la commande, et
 * le journal le dit (`SANDBOX_ALLOWED_FOLDER_MISSING`). Un dossier ajouté qui
 * est dans les données de Nodal LÈVE `NodalHomeReachError` : la commande est
 * refusée plutôt que de lui ouvrir ce dossier.
 *
 * Un chemin relatif est une erreur de l'appelant : on échoue fort plutôt que
 * de le résoudre contre le dossier courant du runner (invariant #4).
 */
export function resolveWritableRoots(
  policy: Pick<ConfinementPolicy, 'writableRoots'>,
  folders: SandboxFolders,
  opts: { machine?: MachineView; log?: PolicyLog } = {},
): string[] {
  const machine = opts.machine ?? thisMachine();
  const log = opts.log ?? defaultPolicyLog;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  const allowed: string[] = [];
  for (const entry of composeAllowedFolders(folders, machine)) {
    if (entry.state === 'allowed') allowed.push(entry.path);
    else if (entry.state === 'missing') {
      log('SANDBOX_ALLOWED_FOLDER_MISSING', { path: entry.path });
    } else if (entry.state === 'refused') {
      throw allowedFolderRefusal(entry.path, machine) ?? new NodalHomeReachError(entry.path);
    }
  }
  for (const root of [...policy.writableRoots, ...allowed]) {
    if (!isAbsolute(root)) {
      throw new Error(`SANDBOX_ROOT_NOT_ABSOLUTE: ${root}`);
    }
    const abs = resolve(root);
    add(abs);
    // Un dossier qui n'existe pas encore a lui aussi sa forme résolue, celle de
    // son ancêtre : il s'écrira à travers elle une fois créé. MXC accepte un
    // dossier absent sans le créer (mesure 5).
    add(real(abs));
  }
  return out;
}

// ─── Les dossiers permis par défaut (décision D3) ────────────────────────────

/** D'où vient un dossier permis : détecté (son programme), ou ajouté par l'utilisateur. */
export type AllowedFolderSource =
  | 'tool-cache'
  | 'comfyui'
  | 'ollama'
  | 'huggingface'
  | 'docker'
  | 'user';

export interface AllowedFolder {
  readonly path: string;
  readonly source: AllowedFolderSource;
}

/**
 * Une entrée de la liste composée, telle que l'écran la montre et que
 * l'ouverture l'applique :
 *   - `allowed` : un dossier détecté gardé, ou un dossier ajouté présent ;
 *   - `removed` : un dossier détecté que l'utilisateur a retiré ;
 *   - `missing` : un dossier ajouté absent du disque, ignoré à l'ouverture ;
 *   - `refused` : un dossier ajouté qui est dans les données de Nodal.
 */
export type AllowedFolderState = 'allowed' | 'removed' | 'missing' | 'refused';

export interface AllowedFolderEntry extends AllowedFolder {
  readonly state: AllowedFolderState;
}

/** Le journal de la politique — injectable pour les tests. */
export type PolicyLog = (code: string, fields: Record<string, unknown>) => void;
const defaultPolicyLog: PolicyLog = (code, fields) => {
  console.warn(`[sandbox] ${code}`, fields);
};

/**
 * LA liste des dossiers permis d'un espace (#876) : les dossiers détectés
 * (`defaultAllowedFolders`) moins ceux que l'utilisateur a retirés, plus ceux
 * qu'il a ajoutés. Recomposée à chaque appel, depuis la machine : seuls les
 * gestes sont gardés en base.
 *
 * Le cache d'outils ne se retire pas : sans lui, `npm install` repart d'un
 * cache vide à chaque commande. Une demande de retrait qui le nommerait ne
 * s'applique pas (l'écran ne la propose pas, l'action la refuse).
 *
 * Un retrait qui ne correspond à aucun dossier détecté (le programme a été
 * désinstallé) reste MONTRÉ, `removed`, pour que le geste ne disparaisse pas
 * en silence. Un ajout déjà détecté n'apparaît qu'une fois.
 */
export function composeAllowedFolders(
  folders: SandboxFolders,
  machine: MachineView = thisMachine(),
): AllowedFolderEntry[] {
  const removed = new Set(folders.removed.map((p) => key(p, machine.platform)));
  const out: AllowedFolderEntry[] = [];
  const seen = new Set<string>();
  for (const f of defaultAllowedFolders(machine)) {
    const k = key(f.path, machine.platform);
    seen.add(k);
    const state: AllowedFolderState =
      f.source !== 'tool-cache' && removed.has(k) ? 'removed' : 'allowed';
    out.push({ ...f, state });
  }
  const candidates = storeCandidates(machine);
  for (const p of folders.removed) {
    const k = key(p, machine.platform);
    if (seen.has(k)) continue;
    seen.add(k);
    const known = candidates.find((c) => key(c.path, machine.platform) === k);
    out.push({ path: p, source: known?.source ?? 'user', state: 'removed' });
  }
  for (const p of folders.added) {
    const k = key(p, machine.platform);
    if (seen.has(k)) continue;
    seen.add(k);
    const state: AllowedFolderState = allowedFolderRefusal(p, machine)
      ? 'refused'
      : isAbsolute(p) && isDirectory(p)
        ? 'allowed'
        : 'missing';
    out.push({ path: p, source: 'user', state });
  }
  return out;
}

/** Ce que la détection lit de la machine — injectable pour les tests. */
export interface MachineView {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

const thisMachine = (): MachineView => ({
  env: process.env,
  home: homedir(),
  platform: process.platform,
});

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Le dossier de ComfyUI Desktop, tel que SA configuration le dit
 * (`config.json`, clé `basePath`) : `%APPDATA%\ComfyUI` sous Windows,
 * `~/Library/Application Support/ComfyUI` sous macOS, `~/.config/ComfyUI`
 * (ou `$XDG_CONFIG_HOME/ComfyUI`) sous Linux. Une installation portable, qui
 * n'écrit pas de configuration, n'est pas trouvée : rien n'est deviné.
 */
function comfyuiBase(m: MachineView): string | null {
  const configDir =
    m.platform === 'win32'
      ? m.env['APPDATA'] && join(m.env['APPDATA'], 'ComfyUI')
      : m.platform === 'darwin'
        ? join(m.home, 'Library', 'Application Support', 'ComfyUI')
        : join(m.env['XDG_CONFIG_HOME'] ?? join(m.home, '.config'), 'ComfyUI');
  if (!configDir) return null;
  try {
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')) as {
      basePath?: unknown;
    };
    return typeof config.basePath === 'string' && isAbsolute(config.basePath)
      ? config.basePath
      : null;
  } catch {
    return null;
  }
}

/**
 * Les candidats de chaque programme, d'après SA configuration : d'abord sa
 * variable d'environnement, sinon son emplacement par défaut documenté.
 *   - ComfyUI : `<basePath>/models` et `<basePath>/output` (modèles, images) ;
 *   - Ollama : `OLLAMA_MODELS`, sinon `~/.ollama/models` (et, sous Linux,
 *     le magasin du service système `/usr/share/ollama/.ollama/models`) ;
 *   - Hugging Face : `HF_HOME`, sinon `$XDG_CACHE_HOME/huggingface` ou
 *     `~/.cache/huggingface` ; plus `HF_HUB_CACHE` / `HUGGINGFACE_HUB_CACHE`
 *     quand ils pointent ailleurs ;
 *   - Docker : le magasin d'images de Docker Desktop
 *     (`%LOCALAPPDATA%\Docker\wsl` sous Windows,
 *     `~/Library/Containers/com.docker.docker/Data/vms` sous macOS) ou du
 *     Docker sans root sous Linux (`$XDG_DATA_HOME/docker`, sinon
 *     `~/.local/share/docker`). Pas `~/.docker` : c'est la configuration du
 *     client, identifiants compris, pas un magasin d'images.
 */
function storeCandidates(m: MachineView): AllowedFolder[] {
  const out: AllowedFolder[] = [];
  const comfy = comfyuiBase(m);
  if (comfy) {
    out.push({ path: join(comfy, 'models'), source: 'comfyui' });
    out.push({ path: join(comfy, 'output'), source: 'comfyui' });
  }
  out.push({
    path: m.env['OLLAMA_MODELS'] ?? join(m.home, '.ollama', 'models'),
    source: 'ollama',
  });
  if (m.platform === 'linux') {
    out.push({ path: '/usr/share/ollama/.ollama/models', source: 'ollama' });
  }
  const cacheHome =
    m.platform === 'linux' && m.env['XDG_CACHE_HOME']
      ? m.env['XDG_CACHE_HOME']
      : join(m.home, '.cache');
  out.push({ path: m.env['HF_HOME'] ?? join(cacheHome, 'huggingface'), source: 'huggingface' });
  for (const name of ['HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE']) {
    const p = m.env[name];
    if (p) out.push({ path: p, source: 'huggingface' });
  }
  if (m.platform === 'win32') {
    if (m.env['LOCALAPPDATA']) {
      out.push({ path: join(m.env['LOCALAPPDATA'], 'Docker', 'wsl'), source: 'docker' });
    }
  } else if (m.platform === 'darwin') {
    out.push({
      path: join(m.home, 'Library', 'Containers', 'com.docker.docker', 'Data', 'vms'),
      source: 'docker',
    });
  } else {
    out.push({
      path: join(m.env['XDG_DATA_HOME'] ?? join(m.home, '.local', 'share'), 'docker'),
      source: 'docker',
    });
  }
  return out;
}

/**
 * LA liste des dossiers permis par défaut (D3) : le cache d'outils de Nodal
 * (créé ici, il est à Nodal), puis les magasins de modèles et d'images que
 * Nodal TROUVE sur cette machine — seulement ceux qui existent, absolus, sans
 * doublon. C'est la liste pré-remplie de l'écran ; `composeAllowedFolders` y
 * applique les gestes de l'utilisateur.
 */
export function defaultAllowedFolders(machine: MachineView = thisMachine()): AllowedFolder[] {
  const cache = toolCacheRoot();
  mkdirSync(cache, { recursive: true });
  const out: AllowedFolder[] = [{ path: cache, source: 'tool-cache' }];
  const seen = new Set<string>([key(cache, machine.platform)]);
  for (const c of storeCandidates(machine)) {
    if (!isAbsolute(c.path) || !existsSync(c.path) || !isDirectory(c.path)) continue;
    const k = key(c.path, machine.platform);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

function key(path: string, platform: NodeJS.Platform): string {
  const r = resolve(path);
  return platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * La clé de comparaison de deux chemins de dossier sur un système : résolus,
 * casse repliée sous Windows. Celle dont la composition se sert ; l'écran du
 * bac à sable (GET /api/sandbox) regroupe et compte les dossiers avec elle.
 */
export function folderKey(path: string, platform: NodeJS.Platform = process.platform): string {
  return key(path, platform);
}
