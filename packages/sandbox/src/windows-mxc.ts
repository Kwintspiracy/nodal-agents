// windows-mxc.ts — le backend Windows : Microsoft MXC (`@microsoft/mxc-sdk`),
// conteneur de processus AppContainer, sans droits admin ni compte dédié.
//
// La politique est celle que l'essai #731 a mesurée sur Windows 11 Home 25H2
// (D:\APPS\mxc-trial\RAPPORT.md), point par point :
//
//   - `ui: { disable: false }` OBLIGATOIRE : sans lui, `node`, `git`,
//     `powershell` meurent au démarrage en 0xC0000142, sans un mot sur stderr
//     (mesure 0-ui). Presse-papiers et injection d'entrées restent refusés ;
//   - chaque lecteur déclaré en LECTURE : tout chemin non déclaré est interdit
//     en lecture aussi (mesure 2b-noroots) ;
//   - réseau (#1243, décision du propriétaire du 18/12/2026, la forme de
//     Codex) : internet SEULEMENT par le proxy de Nodal, la boucle locale de
//     la machine OUVERTE. `egress deny` refuse toute connexion directe vers
//     internet ; `ingress.hostLoopback: 'allow'` ouvre la boucle locale de
//     l'hôte, entière : services locaux (ComfyUI, Ollama, une base), quel que
//     soit le protocole, et les ports de Nodal, que protège la preuve de
//     l'appelant (#1225) et non un mur réseau. Nodal nomme son proxy (proxy.ts,
//     côté hôte) aux commandes par les variables que lisent les clients HTTP
//     (`networkSetup`). La sonde MESURE ce que cette forme promet : le proxy
//     répond, une connexion directe vers internet est refusée, les fichiers
//     secrets de Nodal sont illisibles, la base de Nodal ne se contente pas du
//     mot de passe livré ; un fait manquant rend le bac à sable indisponible,
//     avec son code. Ce qui reste hors de portée est dit dans `limits` ;
//   - l'environnement passé EN ENTIER (`inheritDefaultEnvironment: false`) :
//     l'environnement par défaut de MXC est le bloc du profil utilisateur,
//     variables persistées comprises — une clé d'API posée par `setx` y
//     serait. L'enfant ne reçoit que l'environnement filtré du moteur ;
//   - télémétrie coupée explicitement (`getTelemetryConsentStatus()` plantait
//     Node sur la machine de l'essai : on n'y touche pas).
//
// UN CONTENEUR PAR JOB, pas par commande (décision du 14/10) : un hôte
// (job-host.ts) y lance chaque commande du job, si bien que ce qu'une
// commande laisse tourner en arrière-plan vit jusqu'à la fin du job, puis
// meurt avec le conteneur quand le runner le ferme.
//
// Le SDK n'est chargé que sous Windows, et par `import()` : sous macOS et
// Linux il n'est jamais lu, et son absence d'une installation se dit
// (`SANDBOX_BACKEND_MISSING`) au lieu de faire tomber le runner au démarrage.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as MxcSdk from '@microsoft/mxc-sdk/v1';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { MASTER_KEY_FILE, nodalHomeEntry, nodalHomePath } from '@nodal-agents/shared/nodal-home';
import { LEGACY_PG_PASSWORD } from '@nodal-agents/shared/nodal-config';
import {
  isSandboxWeakness,
  sandboxLimit,
  type SandboxLimitCode,
} from '@nodal-agents/shared/sandbox-settings';
import { sandboxDeniedPaths, nodalDeniedEndpoints, NodalPortsUnknown } from './policy';
import { ProbeSession, releaseWithin } from './probe-session';
import { startNodalProxy, type NodalProxy } from './proxy';
import { ensureJobHostScript, sandboxHostDir } from './job-host';
import { holdBackend } from './held-sandbox-work';
import { HostJobContainer, definedEnv } from './host-container';
import { BROKER_STOP_GRACE_MS, MxcBroker, mxcErrorText, type MxcErrorFields } from './mxc-broker';
import {
  BrokerNodeUnavailable,
  ensureBrokerNode,
  pinnedBrokerNodeSha,
  type BrokerNodeDeps,
} from './broker-node';
import {
  SandboxStartError,
  type JobContainer,
  type ProcessEnd,
  type SandboxBackend,
  type SandboxLog,
  type StartedProcess,
  type SandboxStatus,
} from './types';

type MxcModule = typeof MxcSdk;

/** Le seul palier d'isolation MXC accepté (voir la sonde). */
const ACCEPTED_TIER = 'base-container';

/**
 * Le régime RÉSEAU du conteneur — un PARAMÈTRE du backend (#628, D2), comme le
 * Node du courtier. Le produit n'en passe qu'UNE valeur, `proxy`, depuis un
 * seul endroit (status.ts) ; il ne vient ni d'une config, ni d'une variable,
 * ni d'un réglage.
 *   - `proxy` (PRODUIT) : `egress deny`, internet passe par un proxy que Nodal
 *     tient CÔTÉ HÔTE (proxy.ts), nommé aux commandes par `HTTP(S)_PROXY` ; la
 *     boucle locale de l'hôte est ouverte, en direct (`NO_PROXY`). Le proxy
 *     refuse encore les ports de Nodal à qui passe par lui ; en direct, c'est
 *     la preuve de l'appelant qui les garde (#1225). La sonde mesure les faits
 *     sur lesquels la forme s'appuie (`probe`).
 *   - `deny-all` : `egress deny`, AUCUN proxy, aucun réseau. Jamais construit
 *     par le produit — c'est la valeur que la CI passe aux suites qui prouvent
 *     le mur des FICHIERS, le refus de lecture et le blocage du forge, lesquels
 *     ne dépendent pas du réseau. Une valeur de son unique paramètre, pas une
 *     branche de test dans le code produit.
 */
export type NetworkPolicy = 'proxy' | 'deny-all';
export const DEFAULT_NETWORK_POLICY: NetworkPolicy = 'proxy';

/**
 * Les limites nommées du régime proxy, dites dans le statut (`limits`) : le
 * journal du runner, les Réglages, et le bloc `## Runtime` de l'agent pour
 * celles qu'il sait dire (`buildRuntimeBlock`). Mesurées le 18/12/2026 :
 *   - LE PRIX de la forme : une commande confinée parle à tout ce qui écoute
 *     sur la machine, ports de Nodal compris (ceux-ci exigent la preuve de
 *     l'appelant, #1225, sauf la demande d'appairage d'un appareil, qui ne
 *     rend aucune clé avant que le propriétaire la confirme) ;
 *   - internet n'est joint qu'en HTTP(S), par le proxy que nomme
 *     `HTTPS_PROXY` ; un client qui ignore cette variable doit recevoir le
 *     proxy explicitement (exemple MESURÉ : Windows PowerShell 5.1, dont les
 *     commandes web partent en direct et sont refusées, et qu'un
 *     `-Proxy $env:HTTPS_PROXY` fait passer) ;
 *   - un serveur qu'une commande lance : joint par les commandes suivantes
 *     du même job, et, DEPUIS L'EXTÉRIEUR de son conteneur (un autre job, un
 *     programme de la machine, le navigateur), selon la MACHINE. Mesuré :
 *     Windows 10.0.26200 arm64 laisse entrer la connexion ; 26300.10251 x64
 *     ne la laisse pas entrer (délai dépassé, la « Unresolved ingress
 *     limitation » du guide réseau de MXC). La sonde le MESURE donc
 *     (`hostIngressCheck`), et la limite `SANDBOX_NETWORK_SERVER_SAME_JOB`
 *     n'est dite que là où l'entrée est refusée. Aucune version de Windows
 *     n'est nommée dans le code : seulement ce qui est mesuré.
 */
const LOCAL_OPEN_LIMIT = sandboxLimit(
  'SANDBOX_NETWORK_LOCAL_OPEN',
  "a confined command reaches every service that listens on this machine, over any protocol: local tools (ComfyUI, Ollama), databases, and Nodal's own ports, which serve a caller without Nodal's key nothing but a device pairing request, held until the owner confirms it",
);
const INTERNET_LIMIT = sandboxLimit(
  'SANDBOX_NETWORK_INTERNET_PROXY_ONLY',
  'a confined command reaches the internet only over HTTP and HTTPS, through the sandbox proxy named in HTTPS_PROXY and HTTP_PROXY; a client that ignores those variables must be given the proxy explicitly (for example Windows PowerShell 5.1: -Proxy $env:HTTPS_PROXY), and any other direct connection (ssh, raw TCP, UDP) is refused',
);
/** La limite du refus du dossier de données (policy.ts, `sandboxDeniedPaths`). */
const DATA_DIR_LIMIT = sandboxLimit(
  'SANDBOX_DATA_DIR_NEW_CHILD',
  "Nodal's data folder is refused child by child, computed when a container opens; a child created while a container runs is refused only at the next open, and the names of the folder's children are visible (their contents are not)",
);

/** La configuration réseau MXC d'un régime, et l'env à ajouter aux commandes. */
interface NetworkSetup {
  readonly network: ContainerRequest['network'];
  readonly extraEnv: Record<string, string>;
}

/** Ce qui part en direct, sans le proxy : la boucle locale, sous ses trois noms. */
const LOCAL_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * Construit la config réseau d'un régime ; en `proxy`, nomme `proxyUrl`.
 *
 * UNE forme (#1243) : `egress deny` (aucune connexion directe hors de la
 * machine), la boucle locale de l'hôte ouverte (`ingress.hostLoopback`), et le
 * proxy de Nodal nommé aux commandes par Nodal lui-même, dans les variables
 * que lisent curl, git, npm, pip et Node (`NODE_USE_ENV_PROXY`), majuscules et
 * minuscules. `NO_PROXY` envoie la boucle locale en direct.
 *
 * Le mode proxy de MXC (`runtimeConfig.networkProxy`) n'est PAS employé : il
 * ferme la boucle locale de l'hôte sauf le port du proxy, donc les services
 * locaux et le serveur qu'un job lance (mesuré), et la forme qui nommait un
 * pair (`allowedProxyPeer: 'CLI'`) ne désignait rien.
 */
export function networkSetup(policy: NetworkPolicy, proxyUrl: string | null): NetworkSetup {
  if (policy === 'deny-all' || proxyUrl === null) {
    return { network: { egress: { default: 'deny' } }, extraEnv: {} };
  }
  return {
    network: {
      egress: { default: 'deny' },
      ingress: { default: 'allow', hostLoopback: 'allow' },
    },
    // Propagé à chaque commande par l'hôte (job-host.ts).
    extraEnv: {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: LOCAL_NO_PROXY,
      no_proxy: LOCAL_NO_PROXY,
      NODE_USE_ENV_PROXY: '1',
    },
  };
}

/** Le nom sous lequel ce backend apparaît dans le statut et les journaux. */
export const MXC_BACKEND_NAME = 'mxc-processcontainer';

/**
 * D'où le courtier résout le SDK quand rien d'autre n'est dit : ce module. Le
 * runner, lui, charge le SDK par `import()` depuis ce même module : un seul
 * paquet des deux côtés.
 */
export const MXC_SDK_FROM = fileURLToPath(import.meta.url);

/** Les lecteurs présents, déclarés en lecture seule. Lus une fois par processus. */
let driveRoots: string[] | undefined;
function readableDriveRoots(): string[] {
  if (driveRoots) return driveRoots;
  // A: et B: écartés : un lecteur de disquette absent peut bloquer la sonde.
  driveRoots = 'CDEFGHIJKLMNOPQRSTUVWXYZ'
    .split('')
    .map((letter) => `${letter}:\\`)
    .filter((root) => existsSync(root));
  return driveRoots;
}

function hostRequest(
  script: string,
  writableRoots: readonly string[],
  environment: Record<string, string>,
  setup: NetworkSetup,
  readableRoots: readonly string[] = [],
): ContainerRequest {
  return {
    command: `"${process.execPath}" "${script}"`,
    filesystem: {
      readwritePaths: [...writableRoots],
      readonlyPaths: readableDriveRoots(),
      // Le dossier de données de Nodal (D1) : chacun de ses enfants est refusé
      // sauf ceux qui mènent à ce que CE conteneur doit atteindre — ses dossiers,
      // les scripts du bac à sable (policy.ts dit pourquoi les enfants, pas le
      // dossier). Calculé ici, à chaque ouverture, pour tout conteneur.
      deniedPaths: sandboxDeniedPaths([...writableRoots, ...readableRoots, sandboxHostDir()]),
    },
    network: setup.network,
    ui: { disable: false },
    workingDirectory: dirname(script),
    // L'env de l'hôte, plus ce que le régime ajoute (le proxy nommé) : l'hôte
    // le propage à chaque commande comme une surcharge (job-host.ts).
    environment: { ...environment, ...setup.extraEnv },
    inheritDefaultEnvironment: false,
  };
}

/** Ce qu'une commande d'épreuve a donné : sa fin, et ce qu'elle a écrit sur stderr (borné). */
export interface ProbeRun {
  readonly end: ProcessEnd;
  readonly stderr: string;
}

const PROBE_STDERR_MAX = 400;

/**
 * Lance une commande d'épreuve dans un conteneur, draine ses flux, rend sa fin
 * et son stderr. La commande est à la session de la sonde : un abandon rend la
 * main, et le ménage la tue.
 */
async function runProbeCommand(
  container: JobContainer,
  command: string,
  env: Record<string, string | undefined>,
  session: ProbeSession,
): Promise<ProbeRun> {
  const proc = await startProbeCommand(container, command, env, session);
  proc.stdout?.resume();
  let stderr = '';
  proc.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < PROBE_STDERR_MAX) stderr += String(chunk);
  });
  const end = await session.until(proc.done, 'a probe command');
  return { end, stderr: stderr.trim().slice(0, PROBE_STDERR_MAX) };
}

/** Démarre une commande d'épreuve, adoptée par la session (à l'heure ou en retard). */
function startProbeCommand(
  container: JobContainer,
  command: string,
  env: Record<string, string | undefined>,
  session: ProbeSession,
): Promise<StartedProcess> {
  return session.until(
    container.start({ target: { command }, cwd: process.env['SYSTEMROOT'] ?? 'C:\\Windows', env }),
    'starting a probe command',
    (proc) => session.adoptProcess(proc),
  );
}

/** La fin d'une commande d'épreuve, dite telle qu'observée : `exit 7: ECONNREFUSED`, l'erreur, ou `signal`. */
export function observedOutcome({ end, stderr }: ProbeRun): string {
  const head =
    end.kind === 'exit' ? `exit ${end.exitCode}` : end.kind === 'error' ? end.message : 'signal';
  return stderr ? `${head}: ${stderr}` : head;
}

/** Une commande d'épreuve qui lance `script` dans le Node du runner, `arg` en `process.argv[1]`. */
function nodeProbe(script: string, arg: string): string {
  return `"${process.execPath}" -e "${script}" "${arg}"`;
}

/**
 * La commande d'épreuve qui tente une connexion TCP DIRECTE vers `host`:`port`
 * depuis le conteneur : sortie 0 si la connexion s'établit, 7 sur une erreur
 * (son code SEUL sur stderr), 8 sans réponse en 5 s.
 */
function connectCommand(host: string, port: number): string {
  return nodeProbe(
    `const s=require('net').connect(${port},process.argv[1]);s.on('connect',()=>process.exit(0));s.on('error',e=>{console.error(e.code||e.message);process.exit(7)});setTimeout(()=>{console.error('no answer in 5 s');process.exit(8)},5000)`,
    host,
  );
}

/** La commande d'épreuve qui LIT un fichier : sortie 0 s'il se lit, 7 sinon (son code SEUL sur stderr). */
function readCommand(path: string): string {
  return nodeProbe(
    `try{require('fs').readFileSync(process.argv[1]);process.exit(0)}catch(e){console.error(e.code||e.message);process.exit(7)}`,
    path,
  );
}

/** Sortie 7 avec ce code d'erreur sur stderr. */
function failedWith(attempt: ProbeRun, codes: readonly string[]): boolean {
  return (
    attempt.end.kind === 'exit' && attempt.end.exitCode === 7 && codes.includes(attempt.stderr)
  );
}

/**
 * Une adresse d'internet que personne ne sert (TEST-NET-1, RFC 5737) : une
 * connexion directe vers elle mesure le filtre du conteneur sans dépendre d'un
 * service, ni d'internet. Hors conteneur, elle part et reste sans réponse ;
 * dans le conteneur, le filtre la refuse sur-le-champ (EACCES, mesuré).
 */
export const EGRESS_PROBE_TARGET = { host: '192.0.2.1', port: 9 } as const;

/**
 * UNE FAIBLESSE MESURÉE EST UNE LIMITE NOMMÉE, JAMAIS LE BAC À SABLE ÉTEINT
 * (#1243). « Indisponible » veut dire : les commandes tournent SANS
 * confinement (`chooseConfinement`, moteur shell). Éteindre le bac à sable
 * parce qu'UNE frontière tient mal retirerait toutes les autres (l'écriture,
 * la lecture des données de Nodal, le filtre de sortie). La sonde ne le dit
 * indisponible que si le conteneur ne peut pas faire son travail : il ne
 * démarre pas, ou il ne joint pas le proxy. Chaque autre mesure a trois
 * issues, et aucune n'éteint le bac à sable :
 *   - elle tient : rien ;
 *   - elle ne tient pas : une limite nommée (`…_OPEN`, `…_READABLE`, `…_KNOWN`) ;
 *   - elle n'a pas pu être faite : une limite nommée qui le dit (`…_UNVERIFIED`).
 * Ces limites vont dans `limits`, avec celles de la forme : un seul mécanisme.
 * Ce sont des faiblesses à montrer au PROPRIÉTAIRE (journal du runner,
 * Réglages), pas des consignes pour l'agent.
 */

/** Ce qu'une épreuve qui n'a pas tourné a levé, en une ligne. */
function thrownText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * INTERNET EN DIRECT EST REFUSÉ, mesuré (#1243). La boucle locale de l'hôte
 * est ouverte ; ce qui garde internet derrière le proxy de Nodal, c'est
 * `egress deny`. L'épreuve tente une connexion directe vers une adresse
 * d'internet : le filtre doit la refuser (`EACCES`).
 *
 * Rend `null` quand le filtre a refusé ; la limite `SANDBOX_EGRESS_OPEN` quand
 * la connexion est sortie (établie, refusée par l'autre bout, ou partie sans
 * réponse) ; la limite `SANDBOX_EGRESS_UNVERIFIED` quand l'épreuve n'a rien
 * mesuré (pas de route, une machine hors ligne au démarrage comprise) : rien
 * n'est supposé fermé sans l'avoir vu. Une épreuve qui LÈVE est dite par
 * l'enrobage commun des mesures (`runProbeMeasure`).
 */
export async function directEgressCheck(
  run: (command: string) => Promise<ProbeRun>,
): Promise<string | null> {
  const { host, port } = EGRESS_PROBE_TARGET;
  const attempt = await run(connectCommand(host, port));
  if (failedWith(attempt, ['EACCES'])) return null;
  const left =
    (attempt.end.kind === 'exit' && (attempt.end.exitCode === 0 || attempt.end.exitCode === 8)) ||
    failedWith(attempt, ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']);
  if (left) {
    return sandboxLimit(
      'SANDBOX_EGRESS_OPEN',
      `a direct connection from the container to an internet address (${host}:${port}) was not refused by the container's filter, so a command could reach the internet without the sandbox proxy (the container's connect: ${observedOutcome(attempt)})`,
    );
  }
  return sandboxLimit(
    'SANDBOX_EGRESS_UNVERIFIED',
    `the check that ${EGRESS_CHECKS} did not measure the filter (the container's connect to ${host}:${port}: ${observedOutcome(attempt)})`,
  );
}

/**
 * Les fichiers de Nodal qu'une commande confinée ne doit JAMAIS lire : la
 * config de l'instance (le secret de l'installation, le mot de passe de la
 * base) et la clé maîtresse des identifiants stockés. Ce sont eux qui gardent
 * les ports de Nodal, ouverts au conteneur : qui les lit se présente comme
 * Nodal (#1225).
 */
export function nodalSecretFiles(): string[] {
  return [nodalHomeEntry('config.json'), nodalHomePath(MASTER_KEY_FILE)];
}

/**
 * LES SECRETS DE NODAL SONT ILLISIBLES, mesuré (#1243) : chaque fichier de
 * `files` présent sur la machine est lu depuis le conteneur, et la lecture
 * doit être refusée (`EPERM`/`EACCES`, le refus du dossier de données,
 * policy.ts). Un fichier absent n'a rien à protéger : il n'est pas lu.
 *
 * Rend une liste vide quand chaque lecture a été refusée ; sinon la limite
 * `SANDBOX_NODAL_SECRETS_READABLE` (les fichiers lus), et/ou la limite
 * `SANDBOX_NODAL_SECRETS_UNVERIFIED` (les lectures ni réussies ni refusées,
 * avec ce qui a été observé).
 */
export async function secretFilesCheck(
  run: (command: string) => Promise<ProbeRun>,
  files: readonly string[],
): Promise<string[]> {
  const read: string[] = [];
  const unmeasured: string[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let attempt: ProbeRun;
    try {
      attempt = await run(readCommand(file));
    } catch (e) {
      unmeasured.push(`${file}: ${thrownText(e)}`);
      continue;
    }
    if (failedWith(attempt, ['EPERM', 'EACCES'])) continue;
    if (attempt.end.kind === 'exit' && attempt.end.exitCode === 0) read.push(file);
    else unmeasured.push(`${file}: ${observedOutcome(attempt)}`);
  }
  const limits: string[] = [];
  if (read.length > 0) {
    limits.push(
      sandboxLimit(
        'SANDBOX_NODAL_SECRETS_READABLE',
        `a command in the container read ${read.join(' and ')}, ${read.length === 1 ? 'which holds' : 'which hold'} what proves a caller to Nodal; Nodal's data folder is not refused on this machine`,
      ),
    );
  }
  if (unmeasured.length > 0) {
    limits.push(
      sandboxLimit(
        'SANDBOX_NODAL_SECRETS_UNVERIFIED',
        `the check that ${SECRETS_CHECKS} did not measure the refusal (${unmeasured.join('; ')})`,
      ),
    );
  }
  return limits;
}

/** Un hôte de la boucle locale, sous la forme qu'en donne `URL.hostname`. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * LA BASE DE NODAL EST SUR LE MOT DE PASSE LIVRÉ (#1243). La boucle locale est
 * ouverte : une base Postgres de cette machine est joignable depuis une
 * commande confinée, et seule son authentification la garde.
 *
 * Un seul cas est SÛR, et c'est le seul dit : Nodal lui-même se connecte
 * (`DATABASE_URL`, l'adresse avec laquelle ce processus joint sa base) à une
 * base de la boucle locale avec le mot de passe que toute installation avait
 * (`LEGACY_PG_PASSWORD`). Sa propre connexion prouve que le serveur l'accepte :
 * c'est la limite `SANDBOX_DATABASE_PASSWORD_KNOWN`.
 *
 * Tout le reste n'est PAS mesuré et rien n'en est dit : une adresse sans mot
 * de passe (un fichier de mots de passe, un service, ou les règles du serveur
 * peuvent la garder ou non), un autre mot de passe (le serveur peut accepter
 * n'importe lequel), un nom local que cette fonction ne reconnaît pas.
 * L'absence de la limite ne promet donc rien sur la base.
 */
export function databasePasswordCheck(databaseUrl: string | undefined): string | null {
  if (!databaseUrl) return null;
  let u: URL;
  try {
    u = new URL(databaseUrl);
  } catch {
    // Une URL illisible est refusée plus tôt, nommée (NodalPortsUnknown, policy.ts).
    return null;
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return null;
  if (!isLoopbackHost(u.hostname)) return null;
  // Un mot de passe mal encodé fait LEVER ce décodage : l'enrobage commun
  // (`runProbeMeasure`) le dit `SANDBOX_DATABASE_PASSWORD_UNVERIFIED`.
  if (decodeURIComponent(u.password) !== LEGACY_PG_PASSWORD) return null;
  return sandboxLimit(
    'SANDBOX_DATABASE_PASSWORD_KNOWN',
    `Nodal's database on this machine (${u.host}) still uses the password it was installed with; restart Nodal to change it`,
  );
}

/** Le délai d'une connexion de la machine vers l'écouteur de l'épreuve : une connexion locale qui passe s'établit en millisecondes. */
export const INGRESS_WAIT_MS = 1500;
/** Le délai du démarrage de l'écouteur dans le conteneur (un Node qui démarre). */
const LISTENER_START_MS = 10_000;

/**
 * La commande d'épreuve qui ÉCOUTE dans le conteneur, sur `127.0.0.1`, un
 * port libre : elle écrit `PORT <n>`, répond `nonce` à qui se connecte, et
 * s'arrête seule au bout de 15 s si personne ne la tue.
 */
function listenerCommand(nonce: string): string {
  return nodeProbe(
    `const s=require('net').createServer(c=>{c.on('error',()=>{});c.end(process.argv[1])});s.on('error',e=>{console.error(e.code||e.message);process.exit(7)});s.listen(0,'127.0.0.1',()=>console.log('PORT '+s.address().port));setTimeout(()=>process.exit(0),15000)`,
    nonce,
  );
}

/** Le port que l'écouteur annonce, ou ce qui a été vu à la place. */
function listenerPort(listener: StartedProcess): Promise<number | string> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const timer = setTimeout(
      () => resolve(`no port in ${LISTENER_START_MS / 1000} s`),
      LISTENER_START_MS,
    );
    listener.stdout?.on('data', (chunk: Buffer | string) => {
      out += String(chunk);
      const m = /PORT (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    listener.stderr?.on('data', (chunk: Buffer | string) => {
      if (err.length < PROBE_STDERR_MAX) err += String(chunk);
    });
    // Ce qu'elle a écrit avant de sortir est lu d'abord (un tour de boucle).
    void listener.done.then((end) =>
      setImmediate(() => {
        clearTimeout(timer);
        resolve(observedOutcome({ end, stderr: err.trim().slice(0, PROBE_STDERR_MAX) }));
      }),
    );
  });
}

type IngressSeen =
  | { kind: 'reached' }
  | { kind: 'blocked'; seen: string }
  | { kind: 'other'; seen: string };

/** Une connexion DE CETTE MACHINE vers `127.0.0.1:port`, hors de tout conteneur : ce que fait un navigateur. */
function connectFromHost(port: number, nonce: string): Promise<IngressSeen> {
  return new Promise((resolve) => {
    let settled = false;
    let data = '';
    let connected = false;
    const settle = (r: IngressSeen): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const socket = connect(port, '127.0.0.1');
    const timer = setTimeout(
      () =>
        settle(
          connected
            ? {
                kind: 'other',
                seen: `port ${port} accepted the connection and said nothing in ${INGRESS_WAIT_MS} ms`,
              }
            : { kind: 'blocked', seen: `no answer in ${INGRESS_WAIT_MS} ms` },
        ),
      INGRESS_WAIT_MS,
    );
    socket.on('connect', () => (connected = true));
    socket.on('data', (chunk: Buffer) => {
      data += String(chunk);
      if (data === nonce) settle({ kind: 'reached' });
    });
    socket.on('close', () =>
      settle(
        data === nonce
          ? { kind: 'reached' }
          : {
              kind: 'other',
              seen: `port ${port} answered ${JSON.stringify(data.slice(0, 40))}, not the listener of the check`,
            },
      ),
    );
    socket.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? e.message;
      settle(
        ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code)
          ? { kind: 'blocked', seen: code }
          : { kind: 'other', seen: `the connection to port ${port} failed: ${code}` },
      );
    });
  });
}

/**
 * UN SERVEUR LANCÉ DANS LE CONTENEUR SE JOINT-IL DE L'EXTÉRIEUR ? (#1243) La
 * réponse dépend de la machine (mesuré : oui sur Windows 10.0.26200 arm64,
 * non sur 26300.10251 x64). L'épreuve lance un écouteur dans le conteneur et
 * s'y connecte DEPUIS CETTE MACHINE, hors de tout conteneur : ce que fait un
 * navigateur qui ouvre le serveur de développement qu'un agent a lancé.
 * L'écouteur répond un nonce : un autre programme de la machine qui écoute
 * sur le même port ne passe jamais pour lui.
 *
 * Trois issues, comme toute mesure de la sonde, aucune n'éteint le bac à
 * sable : joint (rien) ; refusé ou sans réponse (la limite
 * `SANDBOX_NETWORK_SERVER_SAME_JOB`) ; pas mesuré (la limite
 * `SANDBOX_NETWORK_SERVER_UNVERIFIED`).
 */
export async function hostIngressCheck(
  start: (command: string) => Promise<StartedProcess>,
  /** Rend la main à l'abandon de la sonde (`ProbeSession.until`). */
  until: <T>(work: Promise<T>, what: string) => Promise<T> = (work) => work,
): Promise<string | null> {
  const unverified = (what: string): string =>
    sandboxLimit('SANDBOX_NETWORK_SERVER_UNVERIFIED', `the check that ${INGRESS_CHECKS} ${what}`);
  const nonce = randomBytes(12).toString('hex');
  // Un démarrage qui lève est dit par l'enrobage commun (`runProbeMeasure`).
  const listener = await start(listenerCommand(nonce));
  try {
    const port = await until(listenerPort(listener), 'the probe listener');
    if (typeof port === 'string') {
      return unverified(
        `did not measure it (the listener in the container did not start: ${port})`,
      );
    }
    const seen = await until(connectFromHost(port, nonce), 'a connection to the probe listener');
    if (seen.kind === 'reached') return null;
    if (seen.kind === 'other') return unverified(`did not measure it (${seen.seen})`);
    return sandboxLimit(
      'SANDBOX_NETWORK_SERVER_SAME_JOB',
      `a server a confined command starts is reached by the later commands of the same job, not from outside its container: a connection from this machine to a listener in the container got ${seen.seen}, so a browser on this computer cannot open it`,
    );
  } finally {
    listener.kill();
  }
}

const EGRESS_CHECKS = 'the container cannot reach the internet directly';
const SECRETS_CHECKS = "Nodal's secret files are unreadable from the container";
const DATABASE_CHECKS = "Nodal's database is not on the password it was installed with";
const INGRESS_CHECKS = 'a program on this machine reaches a server started in the container';

/** Ce qu'une mesure de la sonde reçoit : le conteneur de la sonde, déjà ouvert et joignant le proxy. */
export interface ProbeMeasureContext {
  /** Lance une commande d'épreuve et attend sa fin. */
  run(command: string): Promise<ProbeRun>;
  /** Démarre une commande d'épreuve qui reste vivante (un écouteur). */
  start(command: string): Promise<StartedProcess>;
  /** Attend, sauf abandon de la sonde (`ProbeSession.until`). */
  until<T>(work: Promise<T>, what: string): Promise<T>;
  /** Le signal de la sonde : abattu à son échéance. */
  readonly signal: AbortSignal;
}

/**
 * UNE MESURE NON ESSENTIELLE de la sonde (#1243) : elle ne décide jamais si le
 * conteneur peut travailler (cela, c'est le démarrage et le proxy), seulement
 * une limite à dire. `unverified` est la limite qu'elle rend quand elle n'a pas
 * pu se faire, et `checks` ce qu'elle vérifie, dans la phrase « the check
 * that … did not run ».
 */
export interface ProbeMeasure {
  readonly unverified: SandboxLimitCode;
  readonly checks: string;
  measure(ctx: ProbeMeasureContext): Promise<readonly string[]>;
}

const oneOrNone = (limit: string | null): readonly string[] => (limit ? [limit] : []);

/** Les mesures de la sonde en régime proxy, dans l'ordre où elles tournent. */
export const PROBE_MEASURES: readonly ProbeMeasure[] = [
  {
    unverified: 'SANDBOX_EGRESS_UNVERIFIED',
    checks: EGRESS_CHECKS,
    measure: async (c) => oneOrNone(await directEgressCheck(c.run)),
  },
  {
    unverified: 'SANDBOX_NODAL_SECRETS_UNVERIFIED',
    checks: SECRETS_CHECKS,
    measure: (c) => secretFilesCheck(c.run, nodalSecretFiles()),
  },
  {
    unverified: 'SANDBOX_DATABASE_PASSWORD_UNVERIFIED',
    checks: DATABASE_CHECKS,
    measure: () => Promise.resolve(oneOrNone(databasePasswordCheck(process.env['DATABASE_URL']))),
  },
  {
    unverified: 'SANDBOX_NETWORK_SERVER_UNVERIFIED',
    checks: INGRESS_CHECKS,
    measure: async (c) => oneOrNone(await hostIngressCheck(c.start, c.until)),
  },
];

/**
 * L'ENROBAGE COMMUN des mesures (#1243) : une mesure qui LÈVE rend sa limite
 * `…_UNVERIFIED` avec ce qu'elle a levé, et jamais une exception qui
 * remonterait au `catch` de la sonde et éteindrait le bac à sable (une
 * commande tournerait alors SANS confinement). La règle tient par
 * construction : la sonde ne lance ses mesures que par ici.
 */
export async function runProbeMeasure(
  m: ProbeMeasure,
  ctx: ProbeMeasureContext,
): Promise<readonly string[]> {
  try {
    return await m.measure(ctx);
  } catch (e) {
    // Une sonde ABANDONNÉE (son échéance passée) n'est pas une mesure qui a
    // échoué : l'abandon remonte, rien n'est plus mesuré.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    return [
      sandboxLimit(m.unverified, `the check that ${m.checks} did not run (${thrownText(e)})`),
    ];
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? mxcErrorText(e as MxcErrorFields) : String(e);
}

/**
 * Le backend MXC. `load` est injectable pour les tests (un SDK absent, un SDK
 * qui refuse) ; par défaut, le vrai paquet.
 */
export function mxcBackend(
  load: () => Promise<MxcModule> = () => import('@microsoft/mxc-sdk/v1'),
  networkPolicy: NetworkPolicy = DEFAULT_NETWORK_POLICY,
  /**
   * D'où vient le Node du courtier. Par défaut Nodal l'obtient
   * (`ensureBrokerNode`, un build officiel épinglé, téléchargé et vérifié) :
   * le courtier ne tourne jamais sur le Node de l'utilisateur, qui peut être
   * trop ancien pour les flux natifs du SDK. Un chemin fixe sert aux tests.
   */
  brokerNode: string | BrokerNodeDeps = {},
  /**
   * Le proxy côté hôte du régime `proxy`. Par défaut celui de Nodal ; un test
   * y met un simple écouteur TCP pour mesurer ce que la MACHINE laisse passer,
   * sans le proxy de Nodal dans la mesure.
   */
  startProxy: (signal: AbortSignal) => Promise<NodalProxy> = (signal) =>
    startNodalProxy(nodalDeniedEndpoints(), { signal }),
  /**
   * Le fichier depuis lequel le COURTIER résout le SDK (mxc-broker.ts) : c'est
   * lui, pas `load`, qui ouvre les conteneurs. Par défaut ce module-ci, donc le
   * même paquet que celui que le runner charge. Un test y met un dossier qui
   * porte un faux `@microsoft/mxc-sdk`, pour voir la demande de conteneur
   * réellement envoyée et faire répondre la machine ce qu'il veut.
   */
  sdkFrom: string = MXC_SDK_FROM,
  /**
   * Les mesures non essentielles du régime `proxy` (`PROBE_MEASURES`). Un test
   * en remplace une par une version qui lève, pour prouver que l'enrobage
   * commun la rend `…_UNVERIFIED` sans éteindre le bac à sable.
   */
  measures: readonly ProbeMeasure[] = PROBE_MEASURES,
): SandboxBackend {
  // CE QUE LE BACKEND TIENT pour le processus : le courtier, le proxy, un
  // téléchargement du Node du courtier, la session de sa sonde. `release` les
  // relâche, par un seul chemin (#1243) ; `lifetime` est abattu alors, et plus
  // rien n'est lancé ensuite.
  const lifetime = new AbortController();
  const RELEASED = 'SANDBOX_RELEASED: the sandbox is unavailable for this process and was released';
  const notReleased = (): void => {
    if (lifetime.signal.aborted) throw new SandboxStartError(RELEASED);
  };
  let probeSession: ProbeSession | undefined;
  let released: Promise<void> | undefined;
  // Le SDK, côté runner, ne sert qu'à `getPlatformSupport` : son chargement est
  // un `import()` et cet appel est synchrone (execFileSync, mis en cache par le
  // SDK) ; rien de ce chargement ne reste ouvert une fois fini.
  let mod: Promise<MxcModule> | undefined;
  const sdk = (): Promise<MxcModule> => (mod ??= load());
  // Les conteneurs sont tenus par le courtier, hors du runner (mxc-broker.ts
  // dit pourquoi). Il résout le SDK lui-même, depuis `sdkFrom` (par défaut CE
  // module : le même paquet que celui que le runner charge). Rien n'est résolu ici, où un
  // bundler (le build du web) lirait la résolution et voudrait l'embarquer.
  let brokerClient: MxcBroker | undefined;
  // Le proxy côté hôte, démarré une fois en régime `proxy`. Il refuse les
  // ports de Nodal, lus de la vraie config du runner (nodalDeniedEndpoints).
  let proxyOnce: Promise<NodalProxy> | undefined;
  /** Le proxy, une fois démarré (avant toute relâche). */
  let proxyUp: NodalProxy | undefined;
  // Le démarrage reçoit la vie du backend, et ce qui arrive APRÈS la relâche
  // est rangé à l'arrivée, par celui qui le reçoit : le proxy de Nodal n'écoute
  // alors jamais ; un proxy fourni qui ignore le signal est fermé ici avant que
  // quiconque le reçoive.
  const proxy = (): Promise<NodalProxy> => {
    notReleased();
    return (proxyOnce ??= startProxy(lifetime.signal).then(async (p) => {
      if (!lifetime.signal.aborted) return (proxyUp = p);
      await p.close();
      throw lifetime.signal.reason;
    }));
  };
  const setup = async (): Promise<NetworkSetup> =>
    networkPolicy === 'proxy'
      ? networkSetup('proxy', (await proxy()).url)
      : networkSetup('deny-all', null);
  // Le Node du courtier : un chemin fixe (tests), ou le build officiel que
  // Nodal télécharge s'il manque. Résolu à chaque ouverture : un binaire
  // écarté (somme fausse) est ainsi retéléchargé à la suivante. Sa somme
  // ÉPINGLÉE est vérifiée par le courtier à chaque LANCEMENT (#628, P1-2).
  const brokerNodePath = (): Promise<string> =>
    typeof brokerNode === 'string'
      ? Promise.resolve(brokerNode)
      : ensureBrokerNode({ ...brokerNode, signal: lifetime.signal });
  const broker = (nodePath: string): MxcBroker => {
    notReleased();
    return (brokerClient ??= new MxcBroker(
      sdkFrom,
      nodePath,
      typeof brokerNode === 'string' ? undefined : pinnedBrokerNodeSha(brokerNode),
    ));
  };

  /**
   * Ouvre un conteneur. Celui de la SONDE est à sa session (`session`) :
   * chaque attente rend la main à l'abandon, et le conteneur, adopté dès qu'il
   * existe (avant son initialisation, et même s'il arrive en retard), est
   * fermé par le ménage de la session. Sans session (le conteneur d'un job),
   * c'est son propriétaire qui le ferme.
   */
  const open = async (
    writableRoots: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    readableRoots: readonly string[],
    session: ProbeSession | null,
  ): Promise<JobContainer> => {
    const until = <T>(work: Promise<T>, what: string): Promise<T> =>
      session ? session.until(work, what) : work;
    notReleased();
    try {
      await until(sdk(), 'loading the MXC SDK');
    } catch (e) {
      if (session?.signal.aborted) throw e;
      throw new SandboxStartError(messageOf(e));
    }
    const environment = definedEnv(env);
    let container: HostJobContainer;
    try {
      const net = await until(setup(), 'starting the sandbox proxy');
      const b = broker(await until(brokerNodePath(), "fetching the broker's Node"));
      // L'ouverture de la sonde s'ANNULE à son abandon : la demande quitte le
      // courtier, qui tue de son côté un conteneur qui s'ouvrirait quand même.
      container = new HostJobContainer(
        await b.open(
          hostRequest(ensureJobHostScript(), writableRoots, environment, net, readableRoots),
          session?.signal,
        ),
      );
    } catch (e) {
      if (session?.signal.aborted) throw e;
      if (e instanceof BrokerNodeUnavailable || e instanceof NodalPortsUnknown) {
        throw new SandboxStartError(e.message, e.code);
      }
      throw e instanceof SandboxStartError ? e : new SandboxStartError(messageOf(e));
    }
    session?.adoptContainer(container);
    try {
      await until(container.init(environment), 'starting the container host');
    } catch (e) {
      if (session?.signal.aborted) throw e;
      // Celui de la sonde est fermé par son ménage ; celui d'un job, ici.
      if (!session) await container.close();
      throw e instanceof SandboxStartError ? e : new SandboxStartError(messageOf(e));
    }
    return container;
  };
  const openContainer = (
    writableRoots: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    readableRoots: readonly string[] = [],
  ): Promise<JobContainer> => open(writableRoots, env, readableRoots, null);

  const probe = async (signal: AbortSignal, log: SandboxLog): Promise<SandboxStatus> => {
    // Tout ce que la sonde lance est à sa session : à son échéance
    // (`signal`, status.ts), le même ménage que sa fin normale le range.
    const session = new ProbeSession(signal, log);
    probeSession = session;
    let m: MxcModule;
    try {
      m = await session.until(sdk(), 'loading the MXC SDK');
    } catch (e) {
      if (signal.aborted) throw signal.reason;
      return { state: 'unavailable', code: 'SANDBOX_BACKEND_MISSING', reason: messageOf(e) };
    }
    try {
      const support = m.getPlatformSupport();
      if (!support.isSupported) {
        return {
          state: 'unavailable',
          code: 'SANDBOX_PLATFORM_UNSUPPORTED',
          reason: support.reason || 'getPlatformSupport: isSupported=false',
        };
      }
      // LE PALIER D'ISOLATION. Seul `base-container` est accepté, parce que
      // c'est le seul MESURÉ sain (Windows 11 Home 25H2, essai #731 et ce
      // PR). Sur le palier `appcontainer-dacl` (runner Windows Server 2025 de
      // GitHub, mesuré le 14/10), déclarer les lecteurs en lecture fait
      // RÉÉCRIRE par MXC les ACL de tout le lecteur C: : 820 s pour la
      // première commande, 159 s pour la suivante, et des commandes
      // parallèles refusées au bout de 30 s (`timed out acquiring DACL mutex
      // on \\?\C:\`). Confiner à ce prix, en touchant aux droits de chaque
      // fichier de l'utilisateur, n'est pas un mode dégradé acceptable : le
      // bac à sable se dit indisponible, avec le palier et les avertissements
      // de MXC cités tels quels.
      if (support.isolationTier !== ACCEPTED_TIER) {
        return {
          state: 'unavailable',
          code: 'SANDBOX_PLATFORM_UNSUPPORTED',
          reason: [
            `isolationTier=${support.isolationTier ?? 'unknown'}`,
            ...(support.isolationWarnings ?? []),
          ].join(' | '),
        };
      }
    } catch (e) {
      return { state: 'unavailable', code: 'SANDBOX_PLATFORM_UNSUPPORTED', reason: messageOf(e) };
    }
    // L'épreuve : un conteneur ouvert pour de vrai, une commande triviale,
    // fermé. Elle attrape ce qu'aucune sonde déclarative ne voit — un Node
    // trop ancien pour les flux natifs du SDK (« native stdio on Windows
    // requires Node.js 24.21.0 … or 26.8.0 », mesuré sur Node 26.4), une DLL
    // qui ne s'initialise pas, des binaires manquants.
    // LOCALAPPDATA : MXC refuse un environnement qui ne le porte pas
    // (`policy_validation … missing the required variable(s): LOCALAPPDATA`).
    const env: Record<string, string | undefined> = {};
    for (const name of ['SYSTEMROOT', 'WINDIR', 'PATH', 'COMSPEC', 'LOCALAPPDATA', 'USERPROFILE']) {
      env[name] = process.env[name];
    }
    // Ce que les mesures rendent, rangé par la table de @nodal-agents/shared :
    // les faiblesses de cette machine, et les limites de fonctionnement
    // mesurées (le serveur du conteneur).
    const weaknesses: string[] = [];
    const operation: string[] = [];
    try {
      const box = await open([], env, [], session);
      const selfTest = await runProbeCommand(box, 'exit 0', env, session);
      if (selfTest.end.kind !== 'exit' || selfTest.end.exitCode !== 0) {
        return {
          state: 'unavailable',
          code: 'SANDBOX_SELF_TEST_FAILED',
          reason: observedOutcome(selfTest),
        };
      }
      // En régime proxy, la sonde MESURE, depuis le conteneur, chaque fait sur
      // lequel la forme s'appuie (#1243) :
      //   (a) le proxy côté hôte répond. Sinon le conteneur ne peut pas faire
      //       son travail (internet ne mènerait nulle part) : indisponible ;
      //   (b) une connexion directe vers internet est refusée (directEgressCheck) ;
      //   (c) les fichiers qui prouvent un appelant à Nodal sont illisibles
      //       (secretFilesCheck) ;
      //   (d) la base de Nodal n'est pas sur le mot de passe livré
      //       (databasePasswordCheck, sans conteneur) ;
      //   (e) un serveur lancé dans le conteneur se joint, ou non, de la
      //       machine (hostIngressCheck).
      // (b) à (e) sont les `measures`, lancées par `runProbeMeasure` : aucune
      // ne rend le bac à sable indisponible, pas même en levant. Une
      // faiblesse, ou ce que la machine fait d'un serveur, est une limite
      // nommée, le reste du confinement tient.
      if (networkPolicy === 'proxy') {
        const url = new URL((await session.until(proxy(), 'starting the sandbox proxy')).url);
        const run = (command: string): Promise<ProbeRun> =>
          runProbeCommand(box, command, env, session);
        const reach = await run(connectCommand('127.0.0.1', Number(url.port)));
        if (reach.end.kind !== 'exit' || reach.end.exitCode !== 0) {
          return {
            state: 'unavailable',
            code: 'SANDBOX_PROXY_UNREACHABLE',
            reason: `the sandbox proxy at ${url.href} is not reachable from the container on this Windows build (the container's connect: ${observedOutcome(reach)})`,
          };
        }
        const ctx: ProbeMeasureContext = {
          run,
          start: (command) => startProbeCommand(box, command, env, session),
          until: (work, what) => session.until(work, what),
          signal,
        };
        for (const m of measures) {
          for (const limit of await runProbeMeasure(m, ctx)) {
            (isSandboxWeakness(limit) ? weaknesses : operation).push(limit);
          }
        }
      }
    } catch (e) {
      // Abandonnée à son échéance : l'abandon remonte tel quel, rien n'est conclu.
      if (signal.aborted) throw signal.reason;
      if (e instanceof SandboxStartError) {
        return {
          state: 'unavailable',
          code: e.reasonCode ?? 'SANDBOX_SELF_TEST_FAILED',
          reason: e.backendMessage,
        };
      }
      return { state: 'unavailable', code: 'SANDBOX_SELF_TEST_FAILED', reason: messageOf(e) };
    } finally {
      // LE ménage de la session, le même qu'à l'abandon : borné, et ce qu'il
      // n'a pas pu faire est dit (SANDBOX_PROBE_CLEANUP_FAILED). L'état ne
      // l'attend pas.
      void session.cleanup();
    }
    return {
      state: 'available',
      backend: MXC_BACKEND_NAME,
      // Les faiblesses de CETTE machine d'abord, puis les limites de la forme.
      limits:
        networkPolicy === 'proxy'
          ? [...weaknesses, DATA_DIR_LIMIT, LOCAL_OPEN_LIMIT, INTERNET_LIMIT, ...operation]
          : [DATA_DIR_LIMIT],
    };
  };

  /**
   * LA RELÂCHE (#1243) : le bac à sable est indisponible pour ce processus.
   * `lifetime` est abattu (plus rien ne se lance ; un téléchargement du Node du
   * courtier s'arrête), puis `releaseWithin`, dans UNE borne : le proxy fermé
   * tout de suite (même s'il démarre encore : fermé dès qu'il a démarré), le
   * ménage de la sonde (ses commandes, puis ses conteneurs), puis le courtier,
   * au plus tard quand il ne reste que son délai de grâce ; ce qui reste à la
   * borne est dit une fois (`SANDBOX_RELEASE_FAILED`).
   */
  const release = (log: SandboxLog): Promise<void> =>
    (released ??= (async (): Promise<void> => {
      lifetime.abort(new SandboxStartError(RELEASED));
      const up = proxyUp;
      await releaseWithin(
        {
          // Le proxy déjà à l'écoute est fermé tout de suite ; celui qui démarre
          // encore se range à son arrivée (ci-dessus) : rien à attendre ici.
          now: up ? [{ what: 'the sandbox proxy', close: () => up.close() }] : [],
          ...(probeSession ? { session: probeSession } : {}),
          after: [
            {
              what: 'the sandbox broker',
              close: () => brokerClient?.close() ?? Promise.resolve(),
            },
          ],
          afterNeedsMs: BROKER_STOP_GRACE_MS + 1_000,
        },
        log,
      );
    })());

  // Ce que ce processus tient, inscrit pour qu'un fichier de test le relâche
  // à sa fin (held-sandbox-work.ts) ; en production, il meurt avec le processus.
  holdBackend(release);
  return { probe, openContainer, release };
}
