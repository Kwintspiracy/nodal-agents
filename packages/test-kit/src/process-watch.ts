// process-watch.ts — savoir si un processus de test est MORT sans se laisser
// tromper par la réutilisation de son pid (#834).
//
// `process.kill(pid, 0)` répond pour le pid, pas pour le processus. Windows
// redonne vite un pid libéré : mesuré le 22/10 (Windows 11 26200), le même pid
// revient au bout d'environ 240 créations de processus, soit quelques secondes
// d'une suite qui en lance des centaines. Un processus mort dont le pid sert
// déjà à un inconnu passe donc pour vivant (« expected true to be false » sur
// un test de mort), et un processus tué à tort peut passer pour vivant aussi
// (un test de survie vert pour rien).
//
// Sous Windows, un pid n'est jamais redonné tant qu'un handle ouvert tient le
// processus : l'objet du noyau survit à la mort du processus, et son pid avec
// lui. `watchProcess` ouvre ce handle dès que le test apprend le pid, et
// `alive()` lit le code de sortie du processus TENU, jamais celui du pid. Tant
// que la veille est ouverte, `process.kill(pid, 0)` devient lui aussi exact,
// dans le test comme dans une commande-sonde : le pid ne peut désigner que ce
// processus, vivant ou mort.
//
// Ce que la veille ne peut pas garantir : que le pid désigne encore le bon
// processus AU MOMENT où elle s'ouvre. On l'ouvre dès que le pid est lu, quand
// le processus vient de l'écrire ; un test qui veut en être sûr fait suivre la
// veille d'une preuve d'activité (le compteur qui monte, counter-process.ts).
//
// Sous Unix, un pid n'est redonné qu'après avoir parcouru toute la plage
// (`pid_max`, des millions sous Linux) : `process.kill(pid, 0)` suffit à
// l'échelle d'un test, et la veille ne tient rien.
//
// TUER PAR LA VEILLE, jamais par le numéro (#841). Un `process.kill(pid)` sur
// un pid dont le processus est mort tue celui qui l'a reçu depuis : sous
// Windows, TerminateProcess, code de sortie 1, aucune sortie. Sur la CI
// Windows, `pnpm test` lance trois paquets à la fois ; le nettoyage d'un test
// du banc tuait les pid de lanceurs morts depuis vingt secondes, et l'audit des
// processus du runner a montré ces pid déjà redonnés à des processus d'autres
// paquets (run 39786905701). Quand le receveur était un worker vitest, le
// paquet perdait un fichier sans un mot (« Worker exited unexpectedly »).
// `kill()` ne signale que le processus TENU, et seulement s'il vit : le pid ne
// peut pas désigner un autre processus tant que la veille est ouverte. La
// règle vaut pour tous les tests du dépôt, et la garde
// `src/tests/no-kill-by-pid.test.ts` refuse un `process.kill(pid, signal)` écrit
// ailleurs qu'ici.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { type as kernelName } from 'node:os';
import type * as KoffiModule from 'koffi';

/** Un processus surveillé par le test. `release()` quand le test en a fini. */
export interface ProcessWatch {
  readonly pid: number;
  /** Quand la veille s'est ouverte (`Date.now()`) : depuis quand le test tient ce processus. */
  readonly openedAt: number;
  /** Le processus surveillé vit encore (un processus suspendu ou affamé vit). */
  alive(): boolean;
  /**
   * Tue le processus surveillé s'il vit encore ; ne fait rien s'il est mort.
   * Rend `true` quand un signal est parti.
   */
  kill(signal?: NodeJS.Signals): boolean;
  /** Ferme la veille : le pid redevient libre d'être redonné. Idempotent. */
  release(): void;
}

const SYNCHRONIZE = 0x0010_0000;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
/** `OpenProcess` sur un pid qui ne désigne plus aucun processus. */
const ERROR_INVALID_PARAMETER = 87;

interface Kernel32 {
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  GetExitCodeProcess(proc: unknown, code: number[]): number;
  CloseHandle(h: unknown): number;
  GetLastError(): number;
}

/**
 * Le système qui tourne VRAIMENT, lu une fois au chargement et au noyau
 * (`os.type()`, uname), jamais à `process.platform` (#1322). Des tests simulent
 * un autre système en remplaçant `process.platform` (`down-single-reading`
 * joue Windows sous Linux) ; une veille qui le lisait chargeait kernel32 sur un
 * Linux, ou, à l'inverse, sous Windows, ne tenait rien en se croyant sous Unix.
 * `os.platform()` ne convient pas : il rend `process.platform`, remplacé compris.
 * Le paramètre `platform` des fonctions ci-dessous reste pour les tests du kit.
 */
const HOST_PLATFORM = (
  kernelName() === 'Windows_NT' ? 'win32' : kernelName().toLowerCase()
) as NodeJS.Platform;

/**
 * koffi choisit son module natif d'après `process.platform`, lu quand il est
 * chargé (`detectPlatform`) : chargé pendant qu'un test simule Linux sous
 * Windows, il cherchait le module Linux et levait (#1322). Il est donc chargé
 * d'un seul tenant, synchrone, avec le vrai système remis le temps du
 * chargement : aucun code du test ne s'exécute entre les deux.
 */
function koffiOfThisSystem(): typeof KoffiModule {
  const said = Object.getOwnPropertyDescriptor(process, 'platform');
  const simulated = said !== undefined && process.platform !== HOST_PLATFORM;
  if (simulated) Object.defineProperty(process, 'platform', { ...said, value: HOST_PLATFORM });
  try {
    return createRequire(import.meta.url)('koffi') as typeof KoffiModule;
  } finally {
    if (simulated) Object.defineProperty(process, 'platform', said);
  }
}

let kernel32: Promise<Kernel32> | undefined;

function loadKernel32(): Promise<Kernel32> {
  kernel32 ??= (async (): Promise<Kernel32> => {
    const koffi = koffiOfThisSystem();
    const lib = koffi.load('kernel32.dll');
    koffi.pointer('TESTKIT_HANDLE', koffi.opaque());
    // BOOL est un entier de 4 octets : `int`, pas le `bool` de C.
    return {
      OpenProcess: lib.func(
        'TESTKIT_HANDLE __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)',
      ) as Kernel32['OpenProcess'],
      GetExitCodeProcess: lib.func(
        'int __stdcall GetExitCodeProcess(TESTKIT_HANDLE proc, _Out_ uint32 *code)',
      ) as Kernel32['GetExitCodeProcess'],
      CloseHandle: lib.func(
        'int __stdcall CloseHandle(TESTKIT_HANDLE h)',
      ) as Kernel32['CloseHandle'],
      // koffi préserve la dernière erreur de l'appel précédent.
      GetLastError: lib.func('uint32 __stdcall GetLastError()') as Kernel32['GetLastError'],
    };
  })();
  return kernel32;
}

/**
 * Le processus `pid` vit-il, lu par le signal 0. Deux réponses du système
 * seulement : ESRCH, il n'existe pas (mort) ; EPERM, il existe mais n'est pas à
 * nous (vivant). Toute autre erreur est LEVÉE, jamais lue « mort » (#1278) : un
 * nombre que `process.kill` refuse (`ERR_INVALID_ARG_TYPE`) passait pour un
 * processus mort, et `mustDie` réussissait aussitôt.
 */
function unixAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw new Error(
      `watchProcess(${String(pid)}): process.kill(${String(pid)}, 0) failed: ${String(code)}: ${(e as Error).message}`,
      { cause: e },
    );
  }
}

/**
 * Le plus grand pid du système `platform`. Sous Windows, un DWORD
 * (`OpenProcess` le prend en `uint32`) : 4294967295. Ailleurs, ce que
 * `process.kill` accepte, un entier signé de 32 bits : 2147483647 (au-delà, Node
 * lève `ERR_INVALID_ARG_TYPE` ; le `pid_max` de Linux est bien en dessous).
 */
export function maxPidOf(platform: NodeJS.Platform = HOST_PLATFORM): number {
  return platform === 'win32' ? 4_294_967_295 : 2_147_483_647;
}

/** `n` peut-il désigner un processus sur `platform` : un entier de 1 à `maxPidOf(platform)`. */
export function isPid(n: number, platform: NodeJS.Platform = HOST_PLATFORM): boolean {
  return Number.isInteger(n) && n >= 1 && n <= maxPidOf(platform);
}

/**
 * Surveille le processus `pid`, à ouvrir dès que le test apprend le pid. Lève
 * quand Windows refuse le handle pour une autre raison que « ce pid ne désigne
 * plus rien » : une veille qui ne tiendrait rien ne doit pas se taire.
 *
 * Lève aussi sur ce qui n'est pas un pid, en disant ce qu'elle a reçu (#1278) :
 * c'est la porte par où passent tous les pids des tests. Sans elle, sous Unix,
 * `0` (ou un négatif) désigne un GROUPE de processus pour `process.kill` : la
 * veille dirait « vivant », et `kill()` frapperait le groupe, le worker vitest
 * compris. Ce qu'est un pid dépend du système (`maxPidOf`).
 */
export async function watchProcess(
  pid: number,
  platform: NodeJS.Platform = HOST_PLATFORM,
): Promise<ProcessWatch> {
  if (!isPid(pid, platform)) {
    throw new Error(
      `watchProcess(${String(pid)}): not a pid on ${platform} (an integer from 1 to ${String(maxPidOf(platform))})`,
    );
  }
  if (platform !== 'win32') {
    const alive = (): boolean => unixAlive(pid);
    return {
      pid,
      openedAt: Date.now(),
      alive,
      kill: (signal) => killIfAlive(pid, alive, signal),
      release: () => undefined,
    };
  }
  const k = await loadKernel32();
  const handle = k.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) {
    const err = k.GetLastError();
    // Déjà mort, et son objet déjà détruit : il est mort, et le restera.
    if (err === ERROR_INVALID_PARAMETER) {
      return {
        pid,
        openedAt: Date.now(),
        alive: () => false,
        kill: () => false,
        release: () => undefined,
      };
    }
    throw new Error(`watchProcess(${String(pid)}): OpenProcess error ${String(err)}`);
  }
  let open = true;
  const watch: ProcessWatch = {
    pid,
    openedAt: Date.now(),
    kill(signal?: NodeJS.Signals): boolean {
      // `alive()` lève après `release()` : tuer un pid qu'on ne tient plus est
      // exactement ce que cette méthode existe pour empêcher.
      return killIfAlive(pid, () => watch.alive(), signal);
    },
    alive(): boolean {
      if (!open) throw new Error(`watchProcess(${String(pid)}): read after release`);
      const code = [0];
      if (!k.GetExitCodeProcess(handle, code)) {
        throw new Error(
          `watchProcess(${String(pid)}): GetExitCodeProcess error ${String(k.GetLastError())}`,
        );
      }
      return code[0] === STILL_ACTIVE;
    },
    release(): void {
      if (!open) return;
      open = false;
      k.CloseHandle(handle);
    },
  };
  return watch;
}

function killIfAlive(pid: number, alive: () => boolean, signal?: NodeJS.Signals): boolean {
  if (!alive()) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (e) {
    // ESRCH : il vient de mourir, entre la lecture et le signal.
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw e;
  }
}

/** Ce qu'a donné l'attente de la mort d'un processus tenu. */
export interface DeathWait {
  dead: boolean;
  /** Combien de temps on l'a attendue (`0` quand il était déjà mort). */
  waitedMs: number;
}

/**
 * Attend, borné, que le processus TENU meure : la mort est lue sur lui, jamais
 * sur son pid, et jamais sur une fenêtre fixe qui ne dit pas combien de temps
 * il a survécu.
 */
export async function waitForDeath(watch: ProcessWatch, ms: number): Promise<DeathWait> {
  const started = Date.now();
  for (;;) {
    if (!watch.alive()) return { dead: true, waitedMs: Date.now() - started };
    if (Date.now() - started >= ms) return { dead: false, waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Le message d'un processus tenu qui a survécu à ce qui devait le tuer :
 * « server (pid 4242) held since 12:00:00.000 still alive 5000 ms after closeJobProcessScope ».
 * Un tel échec n'est pas une réutilisation de pid, la veille l'exclut : c'est
 * un processus qui n'est pas mort.
 */
export function survivalMessage(
  watch: ProcessWatch,
  wait: DeathWait,
  what: string,
  after: string,
): string {
  const since = new Date(watch.openedAt).toISOString().slice(11, 23);
  return `${what} (pid ${String(watch.pid)}) held since ${since} still alive ${String(wait.waitedMs)} ms after ${after}`;
}

/**
 * Attend, borné, que le processus TENU meure, et fait échouer le test en
 * disant depuis quand il est tenu et combien de temps il a survécu à `after`.
 */
export async function mustDie(
  watch: ProcessWatch,
  what: string,
  after: string,
  ms = 10_000,
): Promise<void> {
  const wait = await waitForDeath(watch, ms);
  if (!wait.dead) throw new Error(survivalMessage(watch, wait, what, after));
}

/**
 * Les veilles d'un fichier de test : `hold(pid)` à chaque pid lu, `of(pid)`
 * pour relire celle d'un pid tenu, `releaseAll()` dans `afterEach`.
 *
 * `of` lève sur un pid que le registre ne tient pas : un cas qui lirait la
 * mort d'un processus qu'il n'a jamais tenu la lirait sur son numéro (#1319).
 */
export function watchRegistry(): {
  hold(pid: number): Promise<ProcessWatch>;
  of(pid: number): ProcessWatch;
  releaseAll(): void;
} {
  const open: ProcessWatch[] = [];
  return {
    async hold(pid) {
      const watch = await watchProcess(pid);
      open.push(watch);
      return watch;
    },
    of(pid) {
      const watch = open.find((w) => w.pid === pid);
      if (watch === undefined) throw new Error(`watchRegistry: pid ${String(pid)} is not held`);
      return watch;
    },
    releaseAll() {
      for (const w of open.splice(0)) w.release();
    },
  };
}

/**
 * Un processus TERMINÉ dont le numéro reste tenu (#1319) : le « titulaire mort »
 * qu'un test donne à un verrou, ou le pid qu'il donne pour « disparu ».
 *
 * Lancé, tenu dès que son numéro est connu, puis terminé par son handle. Tant
 * que la veille rendue est ouverte, sous Windows, ce numéro ne peut nommer aucun
 * autre processus : un numéro pris à un processus terminé SANS veille peut déjà
 * servir à un inconnu quand le cas le lit, et le cas ne teste plus ce qu'il dit.
 * Sous Unix la veille ne tient rien, et un numéro n'y revient pas à l'échelle
 * d'un test (voir plus haut). L'appelant relâche la veille quand le cas n'a plus
 * besoin du numéro.
 */
export async function endedProcess(): Promise<ProcessWatch> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  let watch: ProcessWatch;
  try {
    watch = await watchProcess(child.pid as number);
  } finally {
    // Par son handle, jamais par le numéro (#841) ; tenu ou non, il s'arrête.
    child.kill('SIGKILL');
  }
  // Borné, et lu sur la veille : un processus qui survivrait à son kill fait
  // échouer l'appel en le disant, il ne le suspend pas.
  const wait = await waitForDeath(watch, 10_000);
  if (!wait.dead) {
    watch.release();
    throw new Error(survivalMessage(watch, wait, 'endedProcess', 'SIGKILL'));
  }
  await exited;
  return watch;
}
