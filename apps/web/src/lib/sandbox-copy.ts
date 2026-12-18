/**
 * sandbox-copy.ts — les MOTS de l'écran du bac à sable (#876).
 *
 * Le runner rend des codes et des chemins (GET /api/sandbox, invariant #2) ;
 * c'est ici, et nulle part ailleurs, qu'ils deviennent des phrases. Un code que
 * cette table ne connaît pas s'affiche tel quel : jamais une phrase inventée à
 * sa place.
 *
 * Un module sans directive : la section (client), le bandeau (serveur) et les
 * lignes de Réglages le lisent.
 */

import type {
  AllowedFolderSourceKey,
  BroadFolder,
  SandboxAgent,
  SandboxState,
} from '@nodal-agents/shared';
import {
  isKnownSandboxLimit,
  isSandboxWeakness,
  sandboxLimitClass,
  sandboxLimitCode,
  type SandboxLimitCode,
  type SandboxPerimeterLine,
} from '@nodal-agents/shared/sandbox-settings';
import { CLI_RUNTIME_LABELS, isCliRuntimeValue } from './cli-runtimes.ts';

// ─── Le système, le moteur ───────────────────────────────────────────────────

/** Le nom du système du runner, tel qu'on le dit. */
export function osName(platform: string): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/** Le moteur du bac à sable, tel qu'on le dit ; un code inconnu, tel quel. */
const ENGINE_WORDS: Record<string, string> = {
  'mxc-processcontainer': 'Windows container (MXC)',
};

export function engineWords(backend: string): string {
  return ENGINE_WORDS[backend] ?? backend;
}

/** Pourquoi le bac à sable n'est pas là, en clair. */
const UNAVAILABLE_WORDS: Record<string, string> = {
  SANDBOX_NOT_IMPLEMENTED: 'Not available on this system yet',
  SANDBOX_BACKEND_MISSING: 'Its package is missing from this install',
  SANDBOX_PLATFORM_UNSUPPORTED: 'This Windows build does not support it',
  SANDBOX_SELF_TEST_FAILED: 'Its self-test failed on this machine',
  SANDBOX_BROKER_START_FAILED: 'Its container host could not start',
  SANDBOX_BROKER_NODE_UNAVAILABLE: 'Its Node runtime could not be fetched',
  SANDBOX_PROXY_UNREACHABLE: 'Its network proxy cannot be reached',
  SANDBOX_NODAL_PORTS_UNKNOWN: "Nodal's own ports are unknown",
  SANDBOX_PROBE_TIMEOUT:
    'Its check did not finish in time when Nodal started; restart Nodal to check again',
};

export function unavailableWords(code: string): string {
  return UNAVAILABLE_WORDS[code] ?? code;
}

// ─── Le régime ───────────────────────────────────────────────────────────────

/** Ce que l'interrupteur et la sonde donnent ensemble, en un mot. */
export type SandboxRegime = 'active' | 'off' | 'unavailable';

export function sandboxRegime(state: Pick<SandboxState, 'status' | 'enabled'>): SandboxRegime {
  if (state.status.state !== 'available') return 'unavailable';
  return state.enabled ? 'active' : 'off';
}

/**
 * Le bac à sable n'existe pas encore sur ce système (`SANDBOX_NOT_IMPLEMENTED`).
 * Ne sert qu'aux MOTS de la carte et du bandeau (un système qui attend sa
 * version, pas une installation cassée) : ce que les contrôles font ne dépend
 * jamais du code, seulement du régime (`sandboxRegime`).
 */
export function notOnThisSystem(state: Pick<SandboxState, 'status'>): boolean {
  return state.status.state === 'unavailable' && state.status.code === 'SANDBOX_NOT_IMPLEMENTED';
}

/** La carte d'état : sa phrase, et les faits de son pied. */
export interface StateCardWords {
  title: string;
  body: string;
  /** ENGINE */
  engine: string;
  /** APPLIES, quand le bac à sable confine. */
  applies?: string;
  /** RESULTS : le code que chaque résultat de commande porte, quand il ne confine pas. */
  results?: string;
  /** Indisponible : le choix gardé en base, dit en une ligne (il ne s'applique pas encore). */
  choice?: string;
}

/** Le choix de l'espace, gardé tel quel, que le moteur n'applique pas tant que la machine ne confine pas. */
export function storedChoiceWords(enabled: boolean): string {
  return `Your choice: ${enabled ? 'on' : 'off'}. It applies once the sandbox works.`;
}

export function stateCardWords(
  state: Pick<SandboxState, 'status' | 'enabled' | 'platform'>,
): StateCardWords {
  const status = state.status;
  if (status.state === 'available') {
    return state.enabled
      ? {
          title: 'Commands are confined',
          body: 'Commands run in a container. They write only in the folders below.',
          engine: engineWords(status.backend),
          applies: 'from the next command',
        }
      : {
          title: 'Commands are not confined',
          body: "They can write anywhere you can and read Nodal's data. Turn it on to confine the next one.",
          engine: `${engineWords(status.backend)}, ready`,
          results: 'SANDBOX_DISABLED',
        };
  }
  if (notOnThisSystem(state)) {
    const os = osName(state.platform);
    return {
      title: `Not available on ${os} yet`,
      body: `Commands run without confinement on this system. The ${os} sandbox comes in a later version.`,
      engine: 'none on this system',
      results: status.code,
      choice: storedChoiceWords(state.enabled),
    };
  }
  return {
    title: 'The sandbox is unavailable',
    body: `${unavailableWords(status.code)}. Commands run without confinement until it works again.`,
    engine: 'not ready on this machine',
    results: status.code,
    choice: storedChoiceWords(state.enabled),
  };
}

// ─── Le périmètre ────────────────────────────────────────────────────────────

/** Une case du périmètre : sa valeur, sa phrase, et si la valeur alerte. */
export interface PerimeterWords {
  value: string;
  subtle: string;
  tone: 'default' | 'warn';
}

/**
 * Les trois valeurs d'une ligne du périmètre (#1243) : la promesse tenue ; la
 * même chose que si la protection n'existait pas, quand une faiblesse dit
 * qu'elle ne tient pas sur cette machine (le vocabulaire de la carte coupée) ;
 * `Not checked`, quand les faiblesses disent seulement qu'elle n'a pas pu être
 * vérifiée.
 */
interface LineValues {
  held: string;
  notHeld: string;
  unchecked: string;
}
const READ_VALUES: LineValues = {
  held: "Nodal's data",
  notHeld: 'Nothing',
  unchecked: 'Not checked',
};
const NETWORK_VALUES: LineValues = {
  held: 'Internet via proxy',
  notHeld: 'Direct internet',
  unchecked: 'Not checked',
};

/**
 * Une ligne du périmètre telle que l'état la MESURE : sa valeur selon ce que
 * les faiblesses qui la démentent (`contradicts` de la table) ont trouvé, et
 * leurs mots à la place de la phrase rassurante (`null` quand rien ne la
 * dément).
 */
function measuredLine(
  limits: readonly string[],
  line: SandboxPerimeterLine,
  values: LineValues,
): { value: string; said: string | null } {
  const against = limits.filter((l) => {
    const c = sandboxLimitClass(l);
    return c.kind === 'weakness' && 'contradicts' in c && c.contradicts === line;
  });
  if (against.length === 0) return { value: values.held, said: null };
  const notHeld = against.some((l) => {
    const c = sandboxLimitClass(l);
    return 'finding' in c && c.finding === 'not-held';
  });
  return {
    value: notHeld ? values.notHeld : values.unchecked,
    said: against.map((l) => limitWords(l).words).join(' '),
  };
}

export function perimeterWords(
  state: Pick<SandboxState, 'status' | 'enabled' | 'platform' | 'writableFolderCount' | 'network'>,
): { write: PerimeterWords; read: PerimeterWords; network: PerimeterWords } {
  const regime = sandboxRegime(state);
  if (regime === 'active') {
    const n = state.writableFolderCount;
    const portsKnown = 'deniedPorts' in state.network;
    const limits = state.status.state === 'available' ? (state.status.limits ?? []) : [];
    const read = measuredLine(limits, 'read', READ_VALUES);
    const internet = measuredLine(limits, 'network', NETWORK_VALUES);
    const local = `Local services on this computer are reachable. ${
      portsKnown ? "Nodal's own ports require its key:" : "Nodal's own ports are unknown."
    }`;
    return {
      write: {
        value: `${n} folder${n === 1 ? '' : 's'}`,
        subtle: 'Agent folders, allowed folders, the shared folder, a temp folder per run.',
        tone: 'default',
      },
      read: {
        value: read.value,
        subtle: read.said ?? 'Its keys, settings and database.',
        tone: read.said ? 'warn' : 'default',
      },
      network: {
        value: internet.value,
        subtle: `${internet.said ?? "Internet over HTTP and HTTPS, through Nodal's proxy."} ${local}`,
        tone: internet.said || !portsKnown ? 'warn' : 'default',
      },
    };
  }
  // Coupé, l'utilisateur l'a voulu : les valeurs alertent. Indisponible, la
  // machine ne le permet pas : les mêmes valeurs, en neutre.
  const tone = regime === 'off' ? 'warn' : 'default';
  return {
    write: {
      value: 'Anywhere',
      subtle:
        regime === 'off'
          ? `Everything your ${osName(state.platform)} account can write.`
          : 'Everything your account can write.',
      tone,
    },
    read: {
      value: 'Nothing',
      subtle:
        regime === 'off'
          ? "Nodal's keys, settings and database are readable."
          : "Nodal's data is readable.",
      tone,
    },
    network: { value: 'Everything', subtle: "Nodal's own ports included.", tone },
  };
}

// ─── Les limites ─────────────────────────────────────────────────────────────

/**
 * Ce que le bac à sable n'arrête pas, une phrase par code de limite. Deux
 * sortes : les limites de FONCTIONNEMENT (le réseau, le dossier de données,
 * un serveur que la machine laisse ou non ouvrir depuis le navigateur, mesuré
 * au démarrage), et les FAIBLESSES que la sonde a trouvées sur CETTE machine
 * (`SANDBOX_LIMITS` de @nodal-agents/shared, la table qui les
 * distingue) : une faiblesse ne coupe jamais le bac à sable ; elle se dit ici,
 * et dans le bandeau (#1243).
 */
const LIMIT_WORDS: Record<SandboxLimitCode, string> = {
  SANDBOX_EGRESS_OPEN:
    "Commands can reach the internet directly, without Nodal's proxy. This computer's container filter does not hold.",
  SANDBOX_EGRESS_UNVERIFIED:
    'Nodal could not check that commands are kept off the internet. This computer may have been offline when Nodal started. Restart Nodal to check again.',
  SANDBOX_NODAL_SECRETS_READABLE:
    "Commands can read Nodal's keys on this computer. With them, a command could act as Nodal.",
  SANDBOX_NODAL_SECRETS_UNVERIFIED:
    'Nodal could not check that commands cannot read its keys. Restart Nodal to check again.',
  SANDBOX_DATABASE_PASSWORD_KNOWN:
    "Nodal's database still uses the password it was installed with. A command could use it to read the database. Restart Nodal to change it.",
  SANDBOX_DATABASE_PASSWORD_UNVERIFIED:
    'Nodal could not check whether its database still uses the password it was installed with. Restart Nodal to check again.',
  SANDBOX_DATA_DIR_NEW_CHILD:
    "A file added to Nodal's data folder during a run is refused from the next run on. Its name can be seen, not its content.",
  SANDBOX_NETWORK_LOCAL_OPEN:
    "Commands reach every service on this computer, Nodal's too. Without Nodal's key, they can only ask to pair a device, which waits for you.",
  SANDBOX_NETWORK_INTERNET_PROXY_ONLY:
    'The internet is reached over HTTP and HTTPS only, through the sandbox proxy named in HTTPS_PROXY. A program that ignores that variable must be given the proxy.',
  SANDBOX_NETWORK_SERVER_SAME_JOB:
    'A server started by a command cannot be opened from your browser on this computer. Later commands of the same run can reach it.',
  SANDBOX_NETWORK_SERVER_UNVERIFIED:
    'Nodal could not check whether a server started by a command can be opened from your browser. Restart Nodal to check again.',
};

/**
 * Une limite : son code, sa phrase, et le texte que le backend a joint (une
 * donnée de diagnostic, jamais la phrase affichée). Un code que cette version
 * ne connaît pas le dit, au lieu d'afficher le texte du backend comme une
 * phrase de l'interface.
 */
export function limitWords(limit: string): { code: string; words: string; detail: string } {
  const at = limit.indexOf(':');
  const code = sandboxLimitCode(limit);
  const detail = at > 0 ? limit.slice(at + 1).trim() : '';
  return {
    code,
    words: isKnownSandboxLimit(code)
      ? LIMIT_WORDS[code]
      : 'This version of Nodal does not describe this limit yet.',
    detail,
  };
}

/** Le bouton qui déplie les limites : leur nombre, et celui des faiblesses parmi elles. */
export function limitsToggleWords(limits: readonly string[]): string {
  const n = limits.length;
  const weak = limits.filter(isSandboxWeakness).length;
  const all = `${n} known limit${n === 1 ? '' : 's'}`;
  return weak === 0 ? all : `${all}, ${weak} weakness${weak === 1 ? '' : 'es'}`;
}

export const LIMITS_TITLE = 'What the sandbox does not stop';

// ─── Les dossiers permis ─────────────────────────────────────────────────────

export function allowedFoldersLede(regime: SandboxRegime): string {
  if (regime === 'unavailable')
    return 'Not applied while the sandbox is unavailable. Kept for when it works.';
  if (regime === 'off')
    return 'Not applied while the sandbox is off. Kept for when you turn it back on.';
  return 'Every command of this workspace can also write here. Stores Nodal finds appear on their own.';
}

/** Le nom du programme d'un magasin que Nodal trouve. */
const FOUND_IN: Record<Exclude<AllowedFolderSourceKey, 'tool-cache' | 'user'>, string> = {
  comfyui: 'ComfyUI',
  ollama: 'Ollama',
  huggingface: 'Hugging Face',
  docker: 'Docker',
};

/** L'étiquette d'un dossier permis : d'où il vient, ou pourquoi il ne s'applique pas. */
export function folderTag(f: {
  source: AllowedFolderSourceKey;
  state: 'allowed' | 'removed' | 'missing' | 'refused';
}): { label: string; variant: 'neutral' | 'info' | 'ok' | 'warn' } {
  if (f.state === 'missing') return { label: 'Not found, skipped', variant: 'warn' };
  if (f.state === 'refused') return { label: "Inside Nodal's data, refused", variant: 'warn' };
  if (f.source === 'tool-cache') return { label: 'Nodal', variant: 'neutral' };
  if (f.source === 'user') return { label: 'Added by you', variant: 'ok' };
  return {
    label: `Found · ${FOUND_IN[f.source]}`,
    variant: f.state === 'removed' ? 'neutral' : 'info',
  };
}

export const ALWAYS_ON = 'Always on';
export const TOOL_CACHE_NOTE =
  'Without it, npm and pip start from an empty cache on every command.';
export const REMOVED_BY_YOU = 'Removed by you';

/** L'alerte d'un ajout refusé parce qu'il est dans les données de Nodal. */
export function nodalDataRefusalWords(path: string, within: string, platform: string): string {
  const same = platform === 'win32' ? path.toLowerCase() === within.toLowerCase() : path === within;
  return same
    ? `${path} is Nodal's data folder. Commands can never write there.`
    : `${path} is inside Nodal's data folder. Commands can never write there.`;
}

/**
 * Le nom d'un dossier et son dossier parent, pour une ligne : `D:\Dev\Nodal`
 * donne `Nodal` et `D:\Dev\`. Une racine de volume (`C:\`, `/`) est son propre
 * nom, sans parent. Les deux séparateurs sont lus : le chemin vient du runner,
 * quel que soit son système.
 */
export function splitFolder(path: string): { name: string; parent: string } {
  const trimmed = path.replace(/[\\/]+$/, '');
  const at = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (trimmed === '' || at < 0 || at === trimmed.length - 1) return { name: path, parent: '' };
  const name = trimmed.slice(at + 1);
  const parent = trimmed.slice(0, at + 1);
  return { name, parent };
}

// ─── Les dossiers des agents ─────────────────────────────────────────────────

export const AGENT_FOLDERS_LEDE =
  "Each agent writes in its own folders. You set them on the agent's page.";
export const EVERY_AGENT = 'Every agent';
export const ALSO_WRITABLE =
  'Also writable during a run: the folder attached to the request, and a temp folder of its own.';

export function withoutFolderWords(names: readonly string[]): string {
  return names.length === 1
    ? `No folder of its own, so it writes only in shared: ${names[0]}.`
    : `No folder of their own, so they write only in shared: ${names.join(', ')}.`;
}

/** Le nom du runtime d'un agent, tel qu'on le dit. */
export function runtimeWords(runtime: string): string {
  return isCliRuntimeValue(runtime) ? CLI_RUNTIME_LABELS[runtime] : runtime;
}

/**
 * La phrase d'un agent dont les commandes ne passent pas par ce bac à sable,
 * d'après le fait que le runner rapporte (`commands`) ; `null` pour un agent
 * confiné.
 */
export function outsideSandboxWords(
  agent: Pick<SandboxAgent, 'name' | 'runtime' | 'commands'>,
): string | null {
  if (agent.commands === 'sandbox') return null;
  if (agent.commands === 'outside') {
    return `${agent.name} runs on ${runtimeWords(agent.runtime)}. Its commands run outside Nodal's sandbox.`;
  }
  return `${agent.name} runs on ${agent.runtime}, which this version does not know. Its commands are not confined by Nodal.`;
}

// ─── Les confirmations ───────────────────────────────────────────────────────

export const TURN_OFF_WORDS = {
  title: 'Turn off the sandbox?',
  message:
    "Commands of every agent in this workspace will run without confinement. They can write anywhere you can and read Nodal's data.",
  confirm: 'Turn off',
} as const;

/** `a`, `a and b`, `a, b and c`. */
function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * La confirmation d'un dossier large (`BroadFolder`, rendu par le runner de la
 * règle `broadFolder`), avec sa conséquence. Quand il contient des données de
 * Nodal, elle dit la limite connue `SANDBOX_DATA_DIR_NEW_CHILD` : ce qui y est
 * reste refusé, un fichier nouveau peut y être créé.
 */
export function broadFolderWords(
  broad: BroadFolder,
  path: string,
  platform: string,
): { title: string; message: string; confirm: string } {
  const everyAgent = 'Commands of every agent in this workspace could write anywhere';
  const data =
    broad.nodalData.length === 0
      ? ''
      : ` It holds Nodal's data, in ${listWords(broad.nodalData)}. Commands could add new files there. What is already there stays refused.`;
  switch (broad.kind) {
    case 'volume-root':
      return {
        title: `Allow all of ${path} ?`,
        message: `${everyAgent} on this drive, ${osName(platform)} and your programs included.${data}`,
        confirm: `Allow ${path}`,
      };
    case 'home':
      return {
        title: 'Allow your whole home folder?',
        message: `${everyAgent} in ${path}, your documents included.${data}`,
        confirm: 'Allow',
      };
    case 'holds-home':
      return {
        title: `Allow all of ${path} ?`,
        message: `${everyAgent} in ${path}, your home folder included.${data}`,
        confirm: `Allow ${path}`,
      };
    case 'holds-nodal-data':
      return {
        title: `Allow all of ${path} ?`,
        message: `${everyAgent} in ${path}.${data}`,
        confirm: `Allow ${path}`,
      };
  }
}

// ─── Le bandeau ──────────────────────────────────────────────────────────────

/**
 * Ce que dit le bandeau du tableau de bord, ou `null` quand il n'a rien à
 * dire. Il parle tant que le bac à sable est coupé, indisponible, ou que son
 * état n'a pas pu être lu : se taire quand on ne sait pas laisserait croire
 * que tout est confiné.
 */
export function sandboxBannerWords(state: SandboxState | null): string | null {
  if (state === null) {
    return 'The sandbox state could not be read. Commands may run without confinement.';
  }
  const regime = sandboxRegime(state);
  if (regime === 'active') {
    // Actif, il confine. Il ne parle que d'une FAIBLESSE trouvée sur cette
    // machine (#1243), jamais d'une limite de fonctionnement.
    const weaknesses =
      state.status.state === 'available'
        ? (state.status.limits ?? []).filter(isSandboxWeakness)
        : [];
    if (weaknesses.length === 0) return null;
    if (weaknesses.length > 1) {
      return `The sandbox is on, with ${weaknesses.length} weaknesses on this computer. See Sandbox settings.`;
    }
    // Ses mots tels quels, en phrases à eux : les passer en minuscule après
    // un deux-points mangerait la majuscule de « Nodal ».
    return `The sandbox is on, with a weakness on this computer. ${limitWords(weaknesses[0]!).words} See Sandbox settings.`;
  }
  if (regime === 'off') {
    return 'The sandbox is off for this workspace. Commands run without confinement.';
  }
  if (state.status.state === 'unavailable' && notOnThisSystem(state)) {
    return 'The sandbox is not available on this system yet. Commands run without confinement.';
  }
  const code = state.status.state === 'unavailable' ? state.status.code : '';
  // La phrase continue celle du bandeau : sa PREMIÈRE lettre seulement passe en
  // minuscule, un nom propre (Nodal, Windows) garde la sienne.
  const words = unavailableWords(code);
  return `The sandbox is unavailable: ${words.charAt(0).toLowerCase()}${words.slice(1)}. Commands run without confinement.`;
}

/** Où mène le lien « Sandbox » : la section, en tête de Safety. */
export const SANDBOX_SETTINGS_HREF = '/settings?page=safety#sandbox';
