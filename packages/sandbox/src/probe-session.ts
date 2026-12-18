// probe-session.ts — ce qu'une sonde de bac à sable possède, et le SEUL
// chemin qui le range (#1243, relecture de #1249, passe 3).
//
// La sonde a une échéance (`createSandbox`, status.ts) : à l'échéance l'état
// est rendu (`SANDBOX_PROBE_TIMEOUT`) et le signal de la sonde est abattu.
// Rendre l'état ne suffit pas : ce que la sonde a lancé (son conteneur, ses
// commandes, un écouteur) vivrait encore alors que le processus est passé pour
// de bon aux commandes sans confinement. La session de sonde le tient :
//
//   - `until` : chaque attente qui peut figer (un démarrage, la fin d'une
//     commande, une demande au courtier) rend la main dès l'abandon. Ce qui
//     arrive APRÈS l'abandon (un conteneur ouvert en retard) est adopté, donc
//     rangé aussitôt ;
//   - `cleanup` : UN ménage, le même à la fin normale et à l'abandon : les
//     commandes tuées, les conteneurs fermés, dans une borne nommée
//     (`SANDBOX_PROBE_CLEANUP_MS`). Il part tout seul à l'abandon, même si le
//     code de la sonde est encore bloqué ailleurs ; la fin de la sonde le
//     rappelle (il ne court qu'une fois) ;
//   - ce que le ménage n'a pas pu faire se DIT, une fois : par lui
//     (`SANDBOX_PROBE_CLEANUP_FAILED`), ou, quand la relâche du backend l'a
//     repris (`claim`), par elle à sa borne (`releaseWithin`,
//     `SANDBOX_RELEASE_FAILED`), invariant #4 : un conteneur pas fermé, une
//     commande pas finie, une attente qui n'a jamais répondu. L'état de la
//     sonde n'attend pas le ménage : il est déjà rendu.
//
// Rien ici ne connaît MXC : tout backend qui sonde dans un conteneur passe
// par là.

import type { JobContainer, SandboxLog, StartedProcess } from './types';

/**
 * La borne du ménage de la sonde : fermer un conteneur, c'est tuer son hôte
 * et attendre sa sortie (mesuré en dizaines de millisecondes). Au-delà, ce
 * qui reste est dit, jamais attendu davantage.
 */
export const SANDBOX_PROBE_CLEANUP_MS = 10_000;

/** Une chose à ranger : ce que c'est, et la promesse de sa fin. */
export interface CleanupStep {
  readonly what: string;
  readonly done: Promise<unknown>;
}
type Step = CleanupStep;

function textOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function boundOf(ms: number): { reached: Promise<void>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reached = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return { reached, clear: () => clearTimeout(timer) };
}

/** Les étapes qui n'ont pas fini avant `bound`, ou qui ont échoué, dites. */
async function unsettled(
  steps: readonly Step[],
  bound: Promise<void>,
  boundMs: number,
): Promise<string[]> {
  const outcomes = await Promise.all(
    steps.map((s) =>
      Promise.race([
        s.done.then(
          () => null,
          (e: unknown) => `${s.what}: ${textOf(e)}`,
        ),
        bound.then(() => `${s.what}: not ended within ${boundMs / 1000} s`),
      ]),
    ),
  );
  return outcomes.filter((o): o is string => o !== null);
}

/**
 * La borne de la relâche d'un backend (`releaseWithin`) : UNE borne, qui part
 * quand la relâche commence.
 */
export const SANDBOX_RELEASE_MS = 10_000;

/** Une chose qu'un backend tient et que sa relâche ferme. */
export interface ReleaseStep {
  readonly what: string;
  close(): Promise<unknown>;
}

/**
 * LA RELÂCHE d'un backend (#1243), dans UNE borne qui part quand elle
 * commence, et dont le reste est dit UNE fois, tout ensemble
 * (`SANDBOX_RELEASE_FAILED`) :
 *   - `now` est fermé tout de suite et n'attend personne (un serveur à
 *     l'écoute) ;
 *   - `session`, le ménage de la sonde (ses commandes, puis ses conteneurs),
 *     dont le bilan est repris ici (`ProbeSession.claim`) ;
 *   - `after` est fermé quand ce ménage a fini, et au plus tard quand il ne
 *     reste plus que `afterNeedsMs` à la borne (ce qui tient les conteneurs
 *     ferme après eux, mais a toujours le temps de se fermer).
 * Ne rejette jamais.
 */
export async function releaseWithin(
  parts: {
    readonly now: readonly ReleaseStep[];
    readonly session?: ProbeSession;
    readonly after: readonly ReleaseStep[];
    readonly afterNeedsMs: number;
  },
  log: SandboxLog,
  boundMs: number = SANDBOX_RELEASE_MS,
): Promise<void> {
  const bound = boundOf(boundMs);
  const closing = (step: ReleaseStep, when: Promise<unknown>): Step => ({
    what: step.what,
    done: when.then(() => step.close()),
  });
  const steps: Step[] = parts.now.map((n) => closing(n, Promise.resolve()));
  const session = parts.session;
  const cleaned = session ? session.claim() : Promise.resolve();
  const latest = boundOf(Math.max(0, boundMs - parts.afterNeedsMs));
  const afterStarts = Promise.race([cleaned, latest.reached]);
  for (const a of parts.after) steps.push(closing(a, afterStarts));
  const [left] = await Promise.all([
    unsettled(steps, bound.reached, boundMs),
    session ? Promise.race([session.idle(), bound.reached]) : undefined,
  ]);
  bound.clear();
  latest.clear();
  const sessionLeft = session ? session.handBack(`not ended within ${boundMs / 1000} s`) : [];
  const remaining = [...sessionLeft, ...left];
  if (remaining.length > 0) log('SANDBOX_RELEASE_FAILED', { remaining });
}

/**
 * Attend la fin de `steps`, `boundMs` au plus, et rend ce qui n'a pas fini ou
 * a échoué, en mots. Le ménage de la sonde et la relâche d'un backend
 * (`SandboxBackend.release`) bornent leurs attentes par ici.
 */
export async function settleWithin(steps: readonly Step[], boundMs: number): Promise<string[]> {
  if (steps.length === 0) return [];
  const bound = boundOf(boundMs);
  try {
    return await unsettled(steps, bound.reached, boundMs);
  } finally {
    bound.clear();
  }
}

export class ProbeSession {
  private readonly containers = new Set<JobContainer>();
  private readonly processes = new Set<StartedProcess>();
  /** Les attentes en cours, par ce qu'elles attendent. */
  private readonly waiting = new Map<number, string>();
  private nextWait = 0;
  private cleaning: Promise<void> | undefined;
  /** Ce que le ménage range encore (fermetures, fins de commande), par nom. */
  private readonly inProgress = new Map<number, string>();
  private nextStep = 0;
  private readonly whenIdle: (() => void)[] = [];
  /**
   * La relâche du backend tient le bilan (`claim`) : rien ne se dit ici, elle
   * nommera à SA borne ce qui est encore en cours. Une fois qu'elle a parlé
   * (`handBack`), ce qu'elle a nommé ne se redit pas.
   */
  private claimed = false;
  private spoken = false;
  /** Déjà dits (par le ménage ou la relâche) : jamais redits. */
  private readonly saidSteps = new Set<number>();
  private readonly saidWaits = new Set<number>();

  constructor(
    readonly signal: AbortSignal,
    private readonly log: SandboxLog,
    private readonly boundMs: number = SANDBOX_PROBE_CLEANUP_MS,
  ) {
    if (signal.aborted) void this.cleanup();
    else signal.addEventListener('abort', () => void this.cleanup(), { once: true });
  }

  /**
   * Attend `work`, sauf abandon : la promesse rejette alors avec la raison du
   * signal. `adopt` reçoit ce que `work` rend, à l'heure ou en retard : un
   * conteneur ou une commande arrivés après l'abandon sont ainsi rangés.
   */
  until<T>(work: Promise<T>, what: string, adopt?: (value: T) => void): Promise<T> {
    const id = this.nextWait++;
    this.waiting.set(id, what);
    const settled = work.then(
      (value) => {
        this.waiting.delete(id);
        adopt?.(value);
        this.changed();
        return value;
      },
      (e: unknown) => {
        this.waiting.delete(id);
        this.changed();
        throw e;
      },
    );
    if (this.signal.aborted) {
      settled.catch(() => undefined);
      return Promise.reject(this.signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(this.signal.reason);
      this.signal.addEventListener('abort', onAbort, { once: true });
      settled.then(
        (value) => {
          this.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (e: unknown) => {
          this.signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  /** Ce conteneur est à la sonde : le ménage le ferme. */
  adoptContainer(container: JobContainer): void {
    this.containers.add(container);
    if (this.cleaning)
      void this.cleanLate({ what: 'the probe container', done: container.close() });
  }

  /** Cette commande est à la sonde : le ménage la tue si elle tourne encore. */
  adoptProcess(proc: StartedProcess): void {
    this.processes.add(proc);
    void proc.done.then(() => this.processes.delete(proc));
    if (this.cleaning) {
      proc.kill();
      void this.cleanLate({ what: 'a probe command', done: proc.done });
    }
  }

  /** LE ménage : une fois, borné, et ce qui reste est dit. */
  cleanup(): Promise<void> {
    return (this.cleaning ??= this.clean());
  }

  private async clean(): Promise<void> {
    const bound = boundOf(this.boundMs);
    // Les commandes d'abord, puis les conteneurs : une commande tuée par son
    // hôte avant que l'hôte ne soit fermé ne lui survit pas, quel que soit
    // le conteneur. Une seule borne pour les deux.
    const commands: Step[] = [];
    for (const proc of this.processes) {
      proc.kill();
      commands.push(this.track({ what: 'a probe command', done: proc.done }));
    }
    const remaining = await unsettled(commands, bound.reached, this.boundMs);
    const containers: Step[] = [];
    for (const container of this.containers) {
      containers.push(this.track({ what: 'the probe container', done: container.close() }));
    }
    remaining.push(...(await unsettled(containers, bound.reached, this.boundMs)));
    bound.clear();
    for (const what of this.waiting.values()) remaining.push(`${what}: still waiting`);
    // Repris par la relâche : elle le dira, une fois, à sa borne.
    if (remaining.length === 0 || this.claimed || this.spoken) return;
    this.markSaid();
    this.log('SANDBOX_PROBE_CLEANUP_FAILED', { remaining });
  }

  private markSaid(): void {
    for (const id of this.inProgress.keys()) this.saidSteps.add(id);
    for (const id of this.waiting.keys()) this.saidWaits.add(id);
  }

  /**
   * La relâche du backend PREND le bilan de cette sonde : plus rien ne se dit
   * ici, la relâche nomme à sa borne ce qui est encore en cours
   * (`handBack`). Rend la fin du ménage (déjà bornée).
   */
  claim(): Promise<void> {
    this.claimed = true;
    return this.cleanup();
  }

  /** Plus rien en cours : ni attente, ni rangement. */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.whenIdle.push(resolve));
  }

  /**
   * La relâche a atteint sa fin ou sa borne : rend ce qui est encore en cours,
   * nommé une fois. Ce qui arrive ensuite (un conteneur ouvert plus tard
   * encore) est rangé et dit ici, seul.
   */
  handBack(notEnded: string): string[] {
    this.claimed = false;
    this.spoken = true;
    const left = [
      ...[...this.inProgress]
        .filter(([id]) => !this.saidSteps.has(id))
        .map(([, what]) => `${what}: ${notEnded}`),
      ...[...this.waiting]
        .filter(([id]) => !this.saidWaits.has(id))
        .map(([, what]) => `${what}: still waiting`),
    ];
    this.markSaid();
    return left;
  }

  private isIdle(): boolean {
    return this.waiting.size === 0 && this.inProgress.size === 0;
  }

  private changed(): void {
    if (this.isIdle()) for (const resolve of this.whenIdle.splice(0)) resolve();
  }

  /** Ce rangement est en cours jusqu'à sa fin (réussie ou non). */
  private track(step: Step): Step {
    const id = this.nextStep++;
    this.inProgress.set(id, step.what);
    const end = (): void => {
      this.inProgress.delete(id);
      this.changed();
    };
    step.done.then(end, end);
    return step;
  }

  /** Ce qui arrive après le ménage : rangé seul, dans une borne à lui. */
  private async cleanLate(step: Step): Promise<void> {
    this.track(step);
    // Pendant la relâche, c'est elle qui l'attend et le nomme.
    if (this.claimed) return;
    const remaining = await settleWithin([step], this.boundMs);
    if (remaining.length > 0) this.log('SANDBOX_PROBE_CLEANUP_FAILED', { remaining });
  }
}
