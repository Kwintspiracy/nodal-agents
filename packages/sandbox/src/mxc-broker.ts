// mxc-broker.ts — le processus qui TIENT les conteneurs MXC, à côté du runner.
//
// MESURÉ le 14/10 (SDK MXC 1.0.0, Node 26.11, Windows 11 Home) : sous
// Windows, le SDK lit les sorties standard d'un processus confiné par
// `fs.createReadStream` sur le handle natif — des lectures BLOQUANTES du pool
// de threads de Node, deux par conteneur ouvert ; `run()` en immobilise un
// par conteneur. Le pool compte 4 threads par défaut : avec deux conteneurs
// vivants, toute lecture de fichier asynchrone du processus qui les tient
// attendait la fermeture de l'un d'eux (un `readFile` de 5 s, un
// troisième conteneur jamais ouvert). Dans le runner, c'est le runner entier
// qui se figeait — base, journaux, livraisons.
//
// D'où ce courtier : un petit processus Node, NON confiné, lancé une fois par
// le runner, qui seul appelle le SDK, avec un pool de threads à sa mesure
// (`UV_THREADPOOL_SIZE`). Il ouvre un conteneur (le SDK, `spawn`), le tue,
// dit quand il s'est arrêté, et RELAIE le canal de son hôte : ce que le runner
// écrit à l'hôte va sur l'entrée standard du conteneur, ce que l'hôte écrit
// sur sa sortie standard revient au runner (job-host.ts dit pourquoi ce canal
// plutôt que le réseau). Le runner mort, l'entrée du courtier se ferme ; il
// tue alors ses conteneurs et s'arrête.
//
// Protocole, une ligne JSON par message, sur l'entrée et la sortie standard
// du courtier :
//   runner → courtier  {op:'open', id, request} | {op:'write', id, data}
//                      | {op:'kill', id} | {op:'cancel', id}
//   (`cancel` : le runner ne veut plus de cette ouverture ; un conteneur qui
//   s'ouvre quand même est tué de ce côté-ci, et le runner n'en entend plus parler)
//   courtier → runner  {id, opened, pid} | {id, error: {code, message, remediation}}
//                      | {id, o}  (ce que l'hôte a écrit sur sa sortie standard)
//                      | {id, exited, output}  (output : la fin de sa sortie
//                        d'erreur, où Node écrit une panne au démarrage)

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { sandboxHostDir } from './job-host';
import { BrokerNodeUnavailable, verifyPinnedNodeSync } from './broker-node';
import { SandboxStartError, type SandboxUnavailableCode } from './types';

/**
 * Taille du pool de threads du courtier : deux lectures bloquantes par
 * conteneur vivant, donc ~60 conteneurs simultanés, très au-delà des jobs
 * concurrents d'un runner.
 */
export const BROKER_THREADPOOL_SIZE = 128;

/**
 * Combien de temps un courtier dont l'entrée est finie attend ses ouvertures
 * en vol (pour les arrêter à l'arrivée) et la fin de ses conteneurs avant de
 * sortir quand même.
 */
export const BROKER_DRAIN_MS = 3_000;

/**
 * Le code de sortie d'un courtier parti à sa borne (`BROKER_DRAIN_MS`) avec un
 * conteneur encore ouvert ou une ouverture en vol. Un courtier qui part sans
 * rien laisser sort en 0.
 */
export const BROKER_EXIT_LEFT_OPEN = 3;

export const MXC_BROKER_SOURCE = `'use strict';
// Courtier MXC de Nodal (@nodal-agents/sandbox, mxc-broker.ts).
const { pathToFileURL } = require('url');
const { createRequire } = require('module');
// Le SDK est résolu depuis le module du runner qui a lancé ce courtier.
const sdkPath = createRequire(process.argv[2]).resolve('@microsoft/mxc-sdk/v1');
let sdk = null;
const procs = new Map();
// LA RÈGLE DU COURTIER (#1243) : un conteneur dont plus personne ne veut est
// arrêté, qu'il soit déjà ouvert ou qu'il finisse de s'ouvrir APRÈS. Plus
// personne n'en veut quand son ouverture est annulée ({op:'cancel'}), quand
// son traitement a échoué ici, ou quand plus personne n'écoute le courtier :
// son entrée est finie (le runner l'a fermé, ou il est mort) ou sa sortie est
// cassée. Une seule règle : unwanted().
const cancelled = new Set();
let ending = false;
const unwanted = (id) => ending || cancelled.has(id);
// Les ouvertures en vol : le courtier ne sort pas avant leur arrivée (elles
// sont arrêtées à l'arrivée), dans la borne DRAIN_MS.
const opening = new Set();
const DRAIN_MS = ${BROKER_DRAIN_MS};
const stop = (c) => { try { c.p.kill(); } catch {} };
// Sa sortie DIT comment il part : 0 quand il ne restait rien, ${BROKER_EXIT_LEFT_OPEN} quand il part
// à sa borne avec un conteneur encore ouvert ou une ouverture en vol (nommés
// sur sa sortie juste avant, quand quelqu'un l'écoute encore).
// Avec un conteneur du vrai MXC encore ouvert, ce départ n'ABOUTIT PAS : le
// SDK lit les sorties de l'hôte par des lectures bloquantes du pool de
// threads de Node (fs.createReadStream sur le handle natif, native-stdio.js),
// et un process.exit() dont un fil du pool est bloqué dans une lecture ne
// finit jamais (mesuré, Node 26.4, Windows : un fs.read sur un tube vide, puis
// process.exit(3) ; le processus vit jusqu'à ce qu'on le tue). Le runner
// l'arrête alors par sa poignée à la fin de sa grâce, et le dit
// (SANDBOX_BROKER_STOPPED, avec ces derniers mots).
const leaveWhenDrained = () => {
  if (ending && opening.size === 0 && procs.size === 0) process.exit(0);
};
const leaveAtBound = () => {
  if (opening.size === 0 && procs.size === 0) process.exit(0);
  const quit = () => process.exit(${BROKER_EXIT_LEFT_OPEN});
  setTimeout(quit, 200);
  try {
    process.stdout.write(JSON.stringify({ leftOpen: { containers: [...procs.values()].map((c) => c.p.id), openings: opening.size } }) + '\\n', quit);
  } catch { quit(); }
};
const abandon = () => {
  if (ending) return;
  ending = true;
  for (const c of procs.values()) stop(c);
  // Borné : une ouverture qui ne rend jamais ne retient pas le courtier.
  setTimeout(leaveAtBound, DRAIN_MS);
  leaveWhenDrained();
};
// Une sortie cassée (le runner est parti pendant une réponse) : plus personne
// n'écoute, même règle que la fin de l'entrée.
process.stdout.on('error', abandon);
const out = (o) => { try { process.stdout.write(JSON.stringify(o) + '\\n'); } catch { abandon(); } };
const load = async () => (sdk = sdk || (await import(pathToFileURL(sdkPath).href)));
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    // Un traitement qui échoue ne fait pas tomber le courtier (et les
    // conteneurs des autres) : son conteneur, s'il existe, n'est plus voulu.
    void handle(m).catch((e) => failed(m, e));
  }
});
process.stdin.on('end', abandon);
function failed(m, e) {
  opening.delete(m.id);
  cancelled.add(m.id);
  const c = procs.get(m.id);
  if (c) { stop(c); track(m.id, c); }
  out({ id: m.id, error: { code: 'SANDBOX_BROKER_HANDLER_FAILED', message: String((e && e.message) || e) } });
  leaveWhenDrained();
}
// La fin d'un conteneur, suivie une fois : il quitte la liste, sa fin est
// dite, et le courtier peut sortir s'il ne restait que lui.
function track(id, c) {
  if (c.tracked) return;
  c.tracked = true;
  let waiting;
  try { waiting = c.p.wait(); } catch { procs.delete(id); leaveWhenDrained(); return; }
  Promise.resolve(waiting).then((w) => w.exitCode, () => null).then((code) => {
    procs.delete(id);
    cancelled.delete(id);
    out({ id, exited: code, output: c.output });
    try { c.p.dispose(); } catch {}
    leaveWhenDrained();
  });
}
async function handle(m) {
  if (m.op === 'cancel') {
    cancelled.add(m.id);
    const c = procs.get(m.id);
    if (c) stop(c);
    return;
  }
  if (m.op === 'kill') {
    const c = procs.get(m.id);
    if (c) stop(c);
    return;
  }
  if (m.op === 'write') {
    const c = procs.get(m.id);
    if (c && c.stdin) { try { c.stdin.write(m.data); } catch {} }
    return;
  }
  if (m.op !== 'open') return;
  let p;
  opening.add(m.id);
  try {
    const s = await load();
    p = await s.spawn(m.request, { telemetry: { enabled: false } });
  } catch (e) {
    opening.delete(m.id);
    // L'erreur du SDK telle quelle, champs séparés : le runner la met en
    // texte (mxcErrorText), remédiation comprise.
    out({ id: m.id, error: { code: e && e.code, message: String((e && e.message) || e), remediation: e && e.remediation } });
    leaveWhenDrained();
    return;
  }
  opening.delete(m.id);
  const c = { p, stdin: null, output: '', tracked: false };
  procs.set(m.id, c);
  // Les flux de l'hôte sont PRIS avant wait() : le SDK ferme une entrée que
  // personne n'a prise quand on attend la fin du processus, et refuse ensuite
  // de rendre sa sortie (wait(), container-process.js) — l'hôte lirait
  // aussitôt la fin de son entrée. Le conteneur est déjà dans la liste : si
  // cette prise échoue (failed), il est arrêté et suivi quand même.
  c.stdin = p.standardInput;
  if (p.standardOutput) {
    p.standardOutput.setEncoding('utf8');
    p.standardOutput.on('data', (d) => out({ id: m.id, o: d }));
  }
  if (p.standardError) {
    p.standardError.setEncoding('utf8');
    p.standardError.on('data', (d) => { c.output = (c.output + d).slice(-2000); });
  }
  track(m.id, c);
  const wanted = !unwanted(m.id);
  // Arrivé alors que plus personne n'en veut : arrêté à l'arrivée, jamais annoncé.
  if (wanted) out({ id: m.id, opened: true, pid: p.id });
  else stop(c);
}
`;

/** Les champs d'une erreur du SDK MXC (`MxcError`) qui disent quoi et que faire. */
export interface MxcErrorFields {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly remediation?: unknown;
}

/**
 * Le texte d'une erreur du SDK MXC, le même qu'elle vienne du courtier ou du
 * runner : `code: message`, puis la REMÉDIATION que MXC donne quand il en
 * donne une. C'est elle qui dit à l'utilisateur quoi faire — pour un Node trop
 * ancien, MXC nomme la version courante dans le message et les versions à
 * installer dans la remédiation (`Use Node.js 24.21.0 or newer within Node.js
 * 24, or Node.js 26.8.0 or newer on Windows.`).
 */
export function mxcErrorText(e: MxcErrorFields): string {
  const message = typeof e.message === 'string' ? e.message : String(e.message);
  const head = typeof e.code === 'string' ? `${e.code}: ${message}` : message;
  return typeof e.remediation === 'string' && e.remediation.trim()
    ? `${head}. ${e.remediation.trim()}`
    : head;
}

/** Le script du courtier, écrit s'il manque ou diffère (même règle que l'hôte). */
function ensureBrokerScript(dir: string = sandboxHostDir()): string {
  const digest = createHash('sha256').update(MXC_BROKER_SOURCE).digest('hex').slice(0, 16);
  const path = join(dir, `mxc-broker-${digest}.cjs`);
  let current: string | null = null;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    current = null;
  }
  if (current !== MXC_BROKER_SOURCE) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, MXC_BROKER_SOURCE, 'utf8');
  }
  return path;
}

/** Un conteneur ouvert par le courtier. */
export interface BrokeredContainer {
  /** Le pid du processus racine du conteneur (l'hôte). */
  readonly pid: number;
  /** Résolue quand le conteneur s'est arrêté, avec la fin de sa sortie d'erreur. */
  readonly exited: Promise<{ code: number | null; output: string }>;
  /** Écrit sur l'entrée standard de l'hôte. */
  write(data: string): void;
  /** Ce que l'hôte écrit sur sa sortie standard, dans l'ordre, rien de perdu. */
  onOutput(listener: (chunk: string) => void): void;
  kill(): void;
}

interface Pending {
  open?: { resolve: (c: BrokeredContainer) => void; reject: (e: Error) => void };
  exit: (r: { code: number | null; output: string }) => void;
  exited: Promise<{ code: number | null; output: string }>;
  /** Sortie de l'hôte arrivée avant qu'on l'écoute ; vidée au premier écouteur. */
  early: string[];
  listener?: (chunk: string) => void;
}

/**
 * Combien de temps un courtier qu'on ferme a pour arrêter ses conteneurs et
 * sortir de lui-même (`BROKER_DRAIN_MS` au plus) avant d'être arrêté par la
 * poignée que Nodal tient sur lui.
 *
 * LA PROPRIÉTÉ DE MXC SUR LAQUELLE REPOSE TOUT ARRÊT DU COURTIER, dite ici et
 * nulle part ailleurs : l'hôte d'un conteneur ne survit pas à son courtier.
 * Ce n'est pas le code de Nodal qui l'assure : c'est MXC. Deux façons de
 * mourir sont prouvées sur le vrai MXC (palier base-container,
 * broker-hard-stop-windows.test.ts) :
 *   - tué par sa poignée : « an open container with a running command: the
 *     host and the command die with the broker » (l'hôte meurt 29 à 39 ms
 *     après lui, mesuré sur Windows 10.0.26300) ;
 *   - Nodal mort : « the Nodal process dies outright while a command runs in a
 *     container: the command goes with it ».
 * Le courtier bloqué à sa borne n'est PAS une troisième façon de mourir : avec
 * un hôte ouvert, sa sortie ne s'achève pas (les lectures bloquantes de MXC,
 * voir le script), il est donc arrêté par sa poignée au bout de ce délai. Ce
 * cas est prouvé jusqu'au bout (« it names the host, the release says so
 * once, and the host does not outlive the release ») et finit par la poignée.
 * Un courtier qui achèverait sa sortie à sa borne avec un hôte encore en vie
 * n'a jamais été observé, et aucun test ne le prouve.
 * Si l'arrêt par la poignée échouait lui aussi, `close()` attendrait la fin
 * du courtier sans borne ; c'est la relâche du backend (`releaseWithin`) qui
 * borne alors l'attente, rend la main à sa borne et nomme le courtier comme
 * non fini. Le courtier et son hôte resteraient en vie.
 */
export const BROKER_STOP_GRACE_MS = BROKER_DRAIN_MS + 1_000;

/**
 * Ce qui appartient à UN processus courtier, créé avec lui : le processus, les
 * demandes qui lui ont été envoyées (une ouverture, puis la fin du conteneur
 * ouvert), et ses derniers mots (ce qu'il dit laisser ouvert en partant à sa
 * borne). Une demande n'existe jamais sans le courtier à qui elle est
 * envoyée ; la fin d'un courtier ne règle que les siennes. Rien d'un courtier
 * n'est lu ni réglé pour le suivant.
 */
interface BrokerProcess {
  readonly child: ChildProcess;
  readonly pending: Map<number, Pending>;
  leftOpen: LeftOpen | undefined;
  /** Résolue quand il a dit ses derniers mots. */
  readonly lastWords: Promise<void>;
}

/** Le client du courtier, côté runner. Un par processus, relancé s'il meurt. */
export class MxcBroker {
  /** Le courtier en service, ou `null`. */
  private proc: BrokerProcess | null = null;
  private nextId = 0;
  /** Fermé (`close`) : plus aucun courtier n'est lancé. */
  private closed = false;

  /**
   * `resolveFrom` : le fichier depuis lequel le courtier résout le SDK.
   * `nodePath` : le Node qui fait tourner le courtier.
   * `expectedSha256` : la somme épinglée de ce Node, vérifiée À CHAQUE
   * lancement (#628, P1-2) ; absente seulement pour un Node fixe de test.
   */
  constructor(
    private readonly resolveFrom: string,
    private readonly nodePath: string = process.execPath,
    private readonly expectedSha256?: string,
  ) {}

  /**
   * Le courtier vivant, ou un courtier NEUF. Le seul endroit qui lance un
   * processus hors conteneur : la somme du Node y est vérifiée d'abord. Rend
   * pourquoi aucun courtier ne sert, sans rien lancer : fermé, une somme
   * fausse (code SANDBOX_BROKER_NODE_UNAVAILABLE), un lancement qui lève.
   * Fermé se lit EN PREMIER : un courtier encore en vie pendant que `close()`
   * attend son départ ne sert plus personne.
   */
  private start(): BrokerProcess | SandboxStartError {
    if (this.closed) return new SandboxStartError(BROKER_CLOSED);
    if (serving(this.proc)) return this.proc;
    if (this.expectedSha256 !== undefined) {
      try {
        verifyPinnedNodeSync(this.nodePath, this.expectedSha256);
      } catch (e) {
        if (!(e instanceof BrokerNodeUnavailable)) throw e;
        return new SandboxStartError(e.message, e.code);
      }
    }
    let child: ChildProcess;
    try {
      child = spawn(this.nodePath, [ensureBrokerScript(), this.resolveFrom], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, UV_THREADPOOL_SIZE: String(BROKER_THREADPOOL_SIZE) },
      });
    } catch (e) {
      // `spawn` peut lever TOUT DE SUITE (Windows : `spawn UNKNOWN` sur un
      // binaire qui n'est pas un exécutable) au lieu d'émettre `error` : même
      // code que l'erreur émise.
      const err = e as NodeJS.ErrnoException;
      return new SandboxStartError(
        `SANDBOX_BROKER_START_FAILED: ${err.code ? `${err.code} ` : ''}${err.message}`,
        'SANDBOX_BROKER_START_FAILED',
      );
    }
    let heard!: () => void;
    const proc: BrokerProcess = {
      child,
      pending: new Map(),
      leftOpen: undefined,
      lastWords: new Promise<void>((r) => (heard = r)),
    };
    let buffer = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let m: BrokerMessage | { leftOpen: LeftOpen };
        try {
          m = JSON.parse(line) as BrokerMessage | { leftOpen: LeftOpen };
        } catch {
          continue; // ligne illisible : ignorée
        }
        if ('leftOpen' in m) {
          // Ses derniers mots, gardés avec LUI.
          proc.leftOpen = m.leftOpen;
          heard();
        } else this.handle(proc, m);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${String(chunk)}`.slice(-2_000);
    });
    // Le courtier mort, ou jamais lancé : UN seul chemin règle tout ce qui
    // l'attend (ouvertures, fins de conteneur — donc les commandes et les
    // fermetures qui attendent ces fins). Rien ne reste en attente.
    child.on('exit', () => {
      this.ended(proc, `SANDBOX_BROKER_EXITED${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      this.ended(
        proc,
        `SANDBOX_BROKER_START_FAILED: ${e.code ? `${e.code} ` : ''}${e.message}`,
        'SANDBOX_BROKER_START_FAILED',
      );
    });
    // Une écriture vers un courtier mort (EPIPE) se règle par `exit` / `error`.
    child.stdin?.on('error', () => undefined);
    // Le runner ne reste pas en vie pour son courtier sans conteneur : voir hold().
    (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    this.proc = proc;
    this.hold();
    return proc;
  }

  /**
   * Le courtier `proc` ne servira plus (mort, ou jamais lancé) : SES demandes
   * sont réglées avec `why` (UN seul chemin pour les ouvertures et les fins de
   * conteneur, donc les commandes et les fermetures qui les attendent), celles
   * d'un autre courtier jamais ; la demande suivante relance un courtier neuf.
   */
  private ended(proc: BrokerProcess, why: string, reasonCode?: SandboxUnavailableCode): void {
    if (this.proc === proc) this.proc = null;
    settleAll(proc, why, reasonCode);
    this.hold();
  }

  /**
   * Tant qu'un conteneur est ouvert (ou en train de s'ouvrir), le processus qui
   * le tient reste en vie : une commande en cours attend une réponse qui ne
   * vient que par le courtier. Sans conteneur, le courtier ne retient rien —
   * le runner, ou un CLI qui a fini, s'arrête sans lui.
   */
  private hold(): void {
    const proc = this.proc;
    if (!proc) return;
    const child = proc.child;
    const out = child.stdout as unknown as { ref?: () => void; unref?: () => void } | null;
    if (proc.pending.size > 0) {
      child.ref();
      out?.ref?.();
    } else {
      child.unref();
      out?.unref?.();
    }
  }

  private handle(proc: BrokerProcess, m: BrokerMessage): void {
    const p = proc.pending.get(m.id);
    if (!p) return;
    if (m.error !== undefined) {
      proc.pending.delete(m.id);
      this.hold();
      const text = mxcErrorText(m.error);
      p.open?.reject(new SandboxStartError(text));
      p.exit({ code: null, output: text });
    } else if (m.opened) {
      const open = p.open;
      p.open = undefined;
      const id = m.id;
      open?.resolve({
        pid: m.pid ?? 0,
        exited: p.exited,
        // Écrire ou tuer va au courtier qui tient ce conteneur, et ne LANCE
        // jamais de courtier : si le sien est mort, le conteneur l'est aussi
        // (`ended` a réglé sa fin), il n'y a personne à qui parler.
        write: (data) => this.post(proc, { op: 'write', id, data }),
        onOutput: (listener) => {
          p.listener = listener;
          for (const chunk of p.early.splice(0)) listener(chunk);
        },
        kill: () => this.post(proc, { op: 'kill', id }),
      });
    } else if (m.o !== undefined) {
      if (p.listener) p.listener(m.o);
      else p.early.push(m.o);
    } else if ('exited' in m) {
      proc.pending.delete(m.id);
      this.hold();
      p.exit({ code: m.exited ?? null, output: m.output ?? '' });
    }
  }

  /** Un message au courtier `proc` s'il sert encore ; rien sinon. */
  private post(proc: BrokerProcess, message: unknown): void {
    if (serving(proc)) proc.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Ouvre un conteneur ; lève `SandboxStartError` avec la raison du SDK.
   *
   * `signal` ANNULE l'ouverture : l'entrée en attente est retirée (le courtier
   * ne retient plus le processus pour elle), la promesse rejette avec la
   * raison du signal, et le courtier tue de son côté un conteneur qui
   * s'ouvrirait quand même.
   */
  open(request: ContainerRequest, signal?: AbortSignal): Promise<BrokeredContainer> {
    const id = ++this.nextId;
    let exit!: Pending['exit'];
    const exited = new Promise<{ code: number | null; output: string }>((r) => (exit = r));
    return new Promise<BrokeredContainer>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      // Seule une ouverture peut LANCER un courtier (start vérifie son Node).
      // La demande appartient au courtier à qui elle est envoyée : sans
      // courtier, elle n'est inscrite nulle part, elle est refusée tout de suite.
      const proc = this.start();
      if (proc instanceof SandboxStartError) {
        reject(proc);
        return;
      }
      const onAbort = (): void => {
        const p = proc.pending.get(id);
        if (!p?.open) return;
        proc.pending.delete(id);
        this.post(proc, { op: 'cancel', id });
        this.hold();
        p.exit({ code: null, output: 'cancelled' });
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle =
        <T>(f: (v: T) => void) =>
        (v: T): void => {
          signal?.removeEventListener('abort', onAbort);
          f(v);
        };
      proc.pending.set(id, {
        open: { resolve: settle(resolve), reject: settle(reject) },
        exit,
        exited,
        early: [],
      });
      this.post(proc, { op: 'open', id, request });
      this.hold();
    });
  }

  /**
   * Ferme le courtier pour de bon : ce qui attend est rejeté, son entrée est
   * fermée (il tue alors ses conteneurs et s'arrête), et s'il ne s'est pas
   * arrêté dans `graceMs` (un courtier figé), il est arrêté par la poignée que
   * Nodal tient sur lui, jamais par son numéro. Aucun courtier n'est relancé
   * ensuite. Rend la main quand le courtier est arrêté ; c'est l'appelant qui
   * borne l'attente. REJETTE, pour le dire, quand le courtier n'est pas parti
   * en ordre : arrêté par sa poignée (`SANDBOX_BROKER_STOPPED`), ou parti à sa
   * borne avec quelque chose encore ouvert (`BROKER_EXIT_LEFT_OPEN`, ce qu'il
   * a nommé dans le message).
   */
  async close(graceMs: number = BROKER_STOP_GRACE_MS): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    if (!proc) return;
    settleAll(proc, BROKER_CLOSED);
    this.hold();
    const child = proc.child;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', (code: number | null) => resolve(code)),
    );
    child.stdin?.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceOver = new Promise<'grace-over'>((resolve) => {
      timer = setTimeout(() => resolve('grace-over'), graceMs);
      timer.unref?.();
    });
    const first = await Promise.race([exited, graceOver]);
    clearTimeout(timer);
    if (first === 'grace-over') child.kill();
    const code = await exited;
    // Le courtier DIT comment il est parti : à sa borne, avec un conteneur
    // encore ouvert ou une ouverture en vol, c'est un fait à dire
    // (invariant #4), avec ce qu'il a nommé.
    if (first === 'grace-over') {
      // Arrêté par sa poignée : il n'est pas parti de lui-même dans sa grâce
      // (figé, ou sa sortie bloquée). Un fait à dire, avec ce qu'il avait dit.
      throw new Error(
        `SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its ${String(
          graceMs / 1000,
        )} s grace and was stopped through its handle${
          proc.leftOpen ? `; it had said: ${leftOpenText(proc.leftOpen)}` : ''
        }`,
      );
    }
    if (code === BROKER_EXIT_LEFT_OPEN) {
      // Ses derniers mots arrivent par sa sortie, qui peut être lue après
      // l'événement `exit` : attendus un court instant, jamais plus.
      await Promise.race([
        proc.lastWords,
        new Promise<void>((resolve) => setTimeout(resolve, 500).unref?.()),
      ]);
      throw new Error(leftOpenText(proc.leftOpen));
    }
  }
}

const BROKER_CLOSED = 'SANDBOX_BROKER_CLOSED: the sandbox broker was closed';

/** Ce courtier sert-il encore (ni sorti, ni arrêté) ? */
function serving(proc: BrokerProcess | null): proc is BrokerProcess {
  const c = proc?.child;
  return c !== undefined && c.exitCode === null && !c.killed;
}

/** Chaque demande de `proc` est rejetée, chaque conteneur qu'il tenait se dit fini. */
function settleAll(proc: BrokerProcess, why: string, reasonCode?: SandboxUnavailableCode): void {
  for (const [id, p] of proc.pending) {
    proc.pending.delete(id);
    p.open?.reject(new SandboxStartError(why, reasonCode));
    p.exit({ code: null, output: why });
  }
}

/** Ce qu'un courtier parti à sa borne a laissé : les pids des hôtes, et les ouvertures en vol. */
interface LeftOpen {
  containers: number[];
  openings: number;
}

function leftOpenText(left: LeftOpen | undefined): string {
  const what = left
    ? [
        ...(left.containers.length > 0
          ? [`container host(s) still running (pid ${left.containers.join(', ')})`]
          : []),
        ...(left.openings > 0 ? [`${String(left.openings)} opening(s) still in flight`] : []),
      ].join(' and ')
    : 'something still open (not named: its last words were not read)';
  return `SANDBOX_BROKER_LEFT_OPEN: the sandbox broker reached its ${String(
    BROKER_DRAIN_MS / 1000,
  )} s bound with ${what}`;
}

interface BrokerMessage {
  id: number;
  opened?: boolean;
  pid?: number;
  error?: MxcErrorFields;
  o?: string;
  exited?: number | null;
  output?: string;
}
