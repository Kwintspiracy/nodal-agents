// status.ts — le bac à sable est-il là, et sinon pourquoi.
//
// Sondé UNE fois par processus, à la première commande (ou au démarrage du
// runner, qui l'appelle pour que la raison apparaisse dans son journal dès
// le boot). La réponse est mise en cache : elle ne change pas tant que le
// processus vit.
//
// INDISPONIBLE ne veut jamais dire « silencieux » (invariant #4) : la raison
// est journalisée UNE fois, avec un code stable, et `getSandboxStatus()` la
// rend à qui la demande — c'est ce que le bandeau permanent de la décision
// D2 lira. Les commandes tournent alors comme avant ce bac à sable (la
// transition D2 : bandeau + double confirmation du Yolo viennent avec
// l'écran).

import {
  isKnownSandboxLimit,
  isSandboxWeakness,
  sandboxLimitCode,
} from '@nodal-agents/shared/sandbox-settings';
import { mxcBackend } from './windows-mxc';
import type { SandboxBackend, SandboxLog, SandboxStatus } from './types';

/** Le backend de ce système, ou `null` quand aucun n'existe encore. */
function platformBackend(platform: NodeJS.Platform): SandboxBackend | null {
  if (platform === 'win32') return mxcBackend();
  // macOS (Seatbelt direct) et Linux (Landlock) : PR suivantes de #628.
  return null;
}

/** Ce que le moteur shell consomme : le statut, et le backend quand il est là. */
export interface Sandbox {
  status(): Promise<SandboxStatus>;
  readonly backend: SandboxBackend | null;
}

type Log = SandboxLog;
const defaultLog: Log = (code, fields) => {
  console.warn(`[sandbox] ${code}`, fields);
};

/**
 * L'ÉCHÉANCE DE LA SONDE, de bout en bout (#1243). Chaque tour attend l'état
 * du bac à sable pour construire son prompt (`getDeploymentContext`) et chaque
 * commande pour choisir son régime : une sonde qui ne finit jamais figerait le
 * processus entier. L'état est donc RENDU à l'échéance, quoi que fasse la
 * sonde.
 *
 * 30 s : au-dessus de la somme des délais que la sonde MXC borne elle-même
 * (l'épreuve d'internet 5 s, la jonction du proxy 5 s, le démarrage de
 * l'écouteur 10 s, la connexion vers lui 1,5 s : 21,5 s), plus l'ouverture du
 * premier conteneur (la sonde entière, mesurée à froid : 4,35 s). Une sonde
 * qui finit sur ses propres délais n'est jamais coupée ; seule une sonde
 * figée (le courtier, le canal de l'hôte, une fermeture qui ne rend pas)
 * atteint l'échéance.
 */
export const SANDBOX_PROBE_DEADLINE_MS = 30_000;

/** La raison de l'abandon d'une sonde : son échéance est passée. */
export class SandboxProbeAbandoned extends Error {
  readonly code = 'SANDBOX_PROBE_TIMEOUT';
  constructor(deadlineMs: number) {
    super(`the sandbox probe did not finish within ${deadlineMs / 1000} s`);
  }
}

/**
 * Construit un bac à sable autour d'un backend. Exporté pour les tests (un
 * backend indisponible, un backend qui refuse de démarrer) ; le reste du
 * dépôt passe par `defaultSandbox()`.
 *
 * L'état est TOUJOURS un état nommé, jamais une promesse rejetée ni pendante :
 *   - une sonde qui lève : `unavailable`, `SANDBOX_SELF_TEST_FAILED`, avec ce
 *     qu'elle a levé ;
 *   - une sonde qui n'a pas fini à l'échéance : `unavailable`,
 *     `SANDBOX_PROBE_TIMEOUT`. Celui qui pose l'échéance POSSÈDE l'annulation :
 *     le signal de la sonde est abattu, et le backend arrête son travail
 *     (ses commandes tuées, son conteneur fermé, par la fermeture bornée de
 *     sa portée, lifecycle.ts, reprise par la relâche ci-dessous, qui dit à sa borne
 *     ce qui n'a pas pu être fait : `SANDBOX_RELEASE_FAILED`). L'état
 *     n'attend pas ce ménage ;
 *   - une sonde qui finit quand même après l'échéance, sans tenir compte du
 *     signal : sa fin est journalisée (`SANDBOX_PROBE_LATE`) et ne change
 *     rien. Un redémarrage de Nodal remesure.
 *
 * Un état INDISPONIBLE, quel qu'en soit le code, fait relâcher au backend
 * tout ce qu'il tient (`SandboxBackend.release`) : plus rien ne sera confiné
 * dans ce processus, et rien du bac à sable ne doit le retenir en vie.
 */
export function createSandbox(
  backend: SandboxBackend | null,
  opts: { platform?: NodeJS.Platform; log?: Log; deadlineMs?: number } = {},
): Sandbox {
  const log = opts.log ?? defaultLog;
  const platform = opts.platform ?? process.platform;
  const deadlineMs = opts.deadlineMs ?? SANDBOX_PROBE_DEADLINE_MS;
  let cached: Promise<SandboxStatus> | undefined;
  const probed = (b: SandboxBackend): Promise<SandboxStatus> => {
    const abandon = new AbortController();
    const abandoned = new SandboxProbeAbandoned(deadlineMs);
    const timedOut: SandboxStatus = {
      state: 'unavailable',
      code: 'SANDBOX_PROBE_TIMEOUT',
      reason: abandoned.message,
    };
    let settled = false;
    const outcome = Promise.resolve()
      .then(() => b.probe(abandon.signal, log))
      .then(
        (s): SandboxStatus => s,
        (e: unknown): SandboxStatus =>
          e === abandoned
            ? timedOut
            : {
                state: 'unavailable',
                code: 'SANDBOX_SELF_TEST_FAILED',
                reason: `the sandbox probe failed: ${e instanceof Error ? e.message : String(e)}`,
              },
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<SandboxStatus>((resolve) => {
      timer = setTimeout(() => {
        // L'état d'abord, puis l'abandon : l'état n'attend pas le ménage.
        resolve(timedOut);
        abandon.abort(abandoned);
      }, deadlineMs);
      timer.unref?.();
    });
    void outcome.then((late) => {
      clearTimeout(timer);
      // Une sonde qui a suivi son signal n'a rien de plus à dire : son ménage
      // parle s'il n'a pas tout rangé. Une sonde qui finit malgré lui, si.
      if (settled && late !== timedOut) {
        log('SANDBOX_PROBE_LATE', {
          state: late.state,
          ...(late.state === 'unavailable' ? { code: late.code, reason: late.reason } : {}),
        });
      }
    });
    return Promise.race([outcome, deadline]).then((s) => {
      settled = true;
      return s;
    });
  };
  const status = (): Promise<SandboxStatus> =>
    (cached ??= (async (): Promise<SandboxStatus> => {
      const s: SandboxStatus = backend
        ? await probed(backend)
        : {
            state: 'unavailable',
            code: 'SANDBOX_NOT_IMPLEMENTED',
            reason: `no sandbox backend for platform ${platform} yet`,
          };
      if (s.state === 'available') {
        log('SANDBOX_ACTIVE', { backend: s.backend, ...(s.limits ? { limits: s.limits } : {}) });
        // Une FAIBLESSE (une frontière affaiblie ou non vérifiée sur cette
        // machine, `SANDBOX_LIMITS` de @nodal-agents/shared) a sa ligne à
        // elle : le bac à sable reste actif, et le propriétaire doit la voir
        // (#1243). Un code que la table ne connaît pas en est une, et la ligne
        // le nomme.
        const weaknesses = (s.limits ?? []).filter(isSandboxWeakness);
        const unclassified = (s.limits ?? [])
          .map(sandboxLimitCode)
          .filter((code) => !isKnownSandboxLimit(code));
        if (weaknesses.length > 0) {
          log('SANDBOX_WEAKENED', {
            weaknesses,
            ...(unclassified.length > 0 ? { unclassified } : {}),
          });
        }
      } else {
        log('SANDBOX_UNAVAILABLE', { code: s.code, reason: s.reason, platform });
        // Indisponible pour la vie du processus : le backend relâche tout ce
        // qu'il tient, sans que l'état l'attende (#1243).
        if (backend) {
          void backend.release(log).catch((e: unknown) => {
            log('SANDBOX_RELEASE_FAILED', {
              remaining: [`the release itself: ${e instanceof Error ? e.message : String(e)}`],
            });
          });
        }
      }
      return s;
    })());
  return { status, backend };
}

let processSandbox: Sandbox | undefined;

/** Le bac à sable de CE processus — un seul, sondé une fois. */
export function defaultSandbox(): Sandbox {
  return (processSandbox ??= createSandbox(platformBackend(process.platform)));
}

/**
 * Tests seulement : le bac à sable de CE processus (`undefined` = celui du
 * système, sondé à la première demande). Le harnais d'une suite qui n'a pas
 * le bac à sable pour sujet le règle UNE fois sur un état déjà réglé (voir
 * apps/runner/src/tests/setup-process-sandbox.ts) ; un fichier dont c'est le
 * sujet le remet à `undefined`.
 */
export function _setProcessSandboxForTests(sandbox: Sandbox | undefined): void {
  processSandbox = sandbox;
}

/**
 * Le statut du bac à sable de ce processus : `available`, ou `unavailable`
 * AVEC son code et sa raison. Le point de lecture du bandeau (D2).
 */
export function getSandboxStatus(): Promise<SandboxStatus> {
  return defaultSandbox().status();
}
