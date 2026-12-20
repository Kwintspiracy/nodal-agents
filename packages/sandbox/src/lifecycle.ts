// lifecycle.ts — UN propriétaire pour tout ce que le bac à sable démarre (#1265).
//
// Quand la fermeture rend la main, tout ce qui a été démarré est fermé ou nommé
// UNE fois, et ce qui arrive ensuite est fermé à son arrivée :
//   - `own` : un départ est au propriétaire dès sa déclaration, avec ce qui le
//     ferme et un RANG ; tant qu'il n'est pas arrivé, il est nommé
//     « starting … » ; arrivé après le début de la fermeture, il est fermé ;
//   - `until` : une attente qui rend la main dès la fermeture, nommée si elle
//     n'a pas répondu à la borne ;
//   - `scope` : un propriétaire tenu à un rang (la sonde), fermé avec son parent
//     ou plus tôt par son signal ; il parle seul, sauf quand son parent se ferme ;
//   - `close` : une fois, dans UNE borne ; un rang part quand les plus petits
//     ont fini, au plus tard à la borne moins son besoin (`needsMs`) ; ce qui
//     reste est dit une fois, ensemble, sous le code du propriétaire.

import type { SandboxLog } from './types';

/** La borne de la relâche d'un backend, qui part quand elle commence. */
export const SANDBOX_RELEASE_MS = 10_000;

/** La borne du ménage de la sonde : au-delà, ce qui reste est dit, jamais attendu. */
export const SANDBOX_PROBE_CLEANUP_MS = 10_000;

function boundOf(ms: number): { reached: Promise<void>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reached = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return { reached, clear: () => clearTimeout(timer) };
}

interface Held {
  readonly what: string;
  readonly rank: number;
  readonly needsMs: number;
  readonly close: () => Promise<unknown>;
  /** Une portée n'est jamais nommée : ce qu'elle tient l'est. */
  readonly scope: Owner | null;
  closing: Promise<void> | null;
  /** Le texte de sa fermeture qui a échoué. */
  failed: string | null;
  said: boolean;
}

interface Wait {
  readonly what: string;
  said: boolean;
}

export interface OwnOptions<T> {
  /** L'ordre de fermeture : le plus petit rang d'abord. */
  readonly rank: number;
  /** Ce qu'il faut pour la fermer : elle part au plus tard à la borne moins ceci. */
  readonly needsMs?: number;
  /** Elle finit d'elle-même (une commande qui sort) : elle n'est alors plus à fermer. */
  readonly endsBy?: (value: T) => Promise<unknown>;
}

export interface OwnerOptions {
  /** Le code sous lequel ce propriétaire dit ce qu'il n'a pas pu fermer. */
  readonly failedCode: string;
  readonly boundMs: number;
  /** Où le dire ; une racine peut le recevoir à sa fermeture (`close`). */
  readonly log?: SandboxLog;
  /** Fermé dès que ce signal tombe. */
  readonly signal?: AbortSignal;
}

export class Owner {
  private readonly controller = new AbortController();
  private readonly held = new Set<Held>();
  private readonly waits = new Set<Wait>();
  private readonly whenChanged: (() => void)[] = [];
  private closing: Promise<void> | undefined;
  private walked = false;
  /** Les rangs de cette portée fermés, ou sa borne : ce qu'attend son rang chez le parent. */
  private ranksDone: Promise<void> = Promise.resolve();
  private log: SandboxLog | undefined;

  constructor(
    private readonly opts: OwnerOptions,
    private readonly parent: Owner | null = null,
  ) {
    this.log = opts.log;
    const s = opts.signal;
    if (s?.aborted) void this.close(s.reason);
    else s?.addEventListener('abort', () => void this.close(s.reason), { once: true });
  }

  /** Abattu quand la fermeture commence. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Lève la raison de la fermeture si elle a commencé : plus rien ne démarre. */
  assertOpen(): void {
    if (this.signal.aborted) throw this.signal.reason;
  }

  /** `starting` est à ce propriétaire dès maintenant ; rend la main à sa fermeture. */
  own<T>(
    what: string,
    starting: Promise<T>,
    close: (value: T) => Promise<unknown>,
    opts: OwnOptions<T>,
  ): Promise<T> {
    const arrived = starting.then((value) => {
      const endsBy = opts.endsBy?.(value);
      this.hold(what, opts.rank, opts.needsMs ?? 0, () => close(value), null, endsBy);
      return value;
    });
    return this.until(arrived, `starting ${what}`);
  }

  /**
   * Attend `work`, sauf fermeture. Nommée (`what`) si elle n'a pas répondu à la
   * borne ; sans nom quand ce qu'elle attend est nommé par son propre propriétaire.
   */
  until<T>(work: Promise<T>, what?: string): Promise<T> {
    if (what !== undefined) {
      const w: Wait = { what, said: false };
      this.waits.add(w);
      const gone = (): void => {
        this.waits.delete(w);
        this.changed();
      };
      void work.then(gone, gone);
    }
    const s = this.signal;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(s.reason);
      if (s.aborted) onAbort();
      else s.addEventListener('abort', onAbort, { once: true });
      void work.then(resolve, reject).finally(() => s.removeEventListener('abort', onAbort));
    });
  }

  /** Une portée tenue à `rank`, fermée avec ce propriétaire ou plus tôt par son signal. */
  scope(what: string, rank: number, opts: OwnerOptions): Owner {
    const child = new Owner(opts, this);
    const close = (): Promise<void> => {
      void child.close(this.signal.reason);
      return child.ranksDone;
    };
    this.hold(what, rank, 0, close, child);
    return child;
  }

  /** LA fermeture : une fois, dans sa borne ; ce qui reste est dit une fois. */
  close(reason?: unknown, log?: SandboxLog): Promise<void> {
    this.log ??= log;
    return (this.closing ??= this.walk(reason));
  }

  private hold(
    what: string,
    rank: number,
    needsMs: number,
    close: () => Promise<unknown>,
    scope: Owner | null,
    endsBy?: Promise<unknown>,
  ): void {
    const h: Held = { what, rank, needsMs, close, scope, closing: null, failed: null, said: false };
    this.held.add(h);
    // Finie d'elle-même, en succès comme en erreur : plus rien à fermer.
    const ended = (): void => {
      if (h.closing) return;
      this.held.delete(h);
      this.changed();
    };
    void endsBy?.then(ended, ended);
    if (this.signal.aborted) this.closeLate(h);
  }

  private shut(h: Held): Promise<void> {
    return (h.closing ??= h.close().then(
      () => {
        // Une portée qui tient encore ce qui n'a pas fini reste tenue, pour être dite.
        if (!h.scope?.holdsAnything()) this.held.delete(h);
        this.changed();
      },
      (e: unknown) => {
        h.failed = e instanceof Error ? e.message : String(e);
        this.changed();
      },
    ));
  }

  private async walk(reason: unknown): Promise<void> {
    this.controller.abort(reason ?? new Error('closed'));
    const boundMs = this.opts.boundMs;
    const bound = boundOf(boundMs);
    const timers = [bound];
    const ranks = [...new Set([...this.held].map((h) => h.rank))].sort((a, b) => a - b);
    let lower: Promise<unknown> = Promise.resolve();
    for (const rank of ranks) {
      const these = [...this.held].filter((h) => h.rank === rank);
      const latest = boundOf(Math.max(0, boundMs - Math.max(...these.map((h) => h.needsMs))));
      timers.push(latest);
      // Relu au tour du rang : ce qui a fini de lui-même entre-temps n'est pas fermé.
      lower = Promise.race([lower, latest.reached]).then(() =>
        Promise.all(these.filter((h) => this.held.has(h)).map((h) => this.shut(h))),
      );
    }
    this.ranksDone = Promise.race([lower, bound.reached]).then(() => undefined);
    await Promise.race([Promise.all([lower, this.idle()]), bound.reached]);
    for (const t of timers) t.clear();
    this.walked = true;
    if (!this.parent?.isWalking()) {
      this.tell(this.leftovers(`not ended within ${boundMs / 1000} s`));
    }
  }

  /** Arrivé après le début de la fermeture : fermé ; nommé seul hors de toute fermeture en cours. */
  private closeLate(h: Held): void {
    const shut = this.shut(h);
    if (this.isWalking() || this.parent?.isWalking()) return;
    const bound = boundOf(this.opts.boundMs);
    void Promise.race([shut.then(() => true), bound.reached.then(() => false)]).then((ended) => {
      bound.clear();
      if (h.scope || h.said || (ended && h.failed === null)) return;
      h.said = true;
      this.tell([`${h.what}: ${h.failed ?? `not ended within ${this.opts.boundMs / 1000} s`}`]);
    });
  }

  private isWalking(): boolean {
    return this.closing !== undefined && !this.walked;
  }

  private tell(remaining: string[]): void {
    if (remaining.length === 0) return;
    // Un propriétaire sans journal est une faute de câblage : elle se voit.
    if (!this.log) throw new Error(`${this.opts.failedCode}: no log for ${remaining.join('; ')}`);
    this.log(this.opts.failedCode, { remaining });
  }

  /** Ce que ce propriétaire et ses portées n'ont pas rangé, pas encore dit. */
  private leftovers(notEnded: string): string[] {
    const out: string[] = [];
    for (const h of [...this.held].sort((a, b) => a.rank - b.rank)) {
      if (h.scope) out.push(...h.scope.leftovers(notEnded));
      else if (!h.said) out.push(`${h.what}: ${h.failed ?? notEnded}`);
      h.said = true;
    }
    for (const w of this.waits) {
      if (!w.said) out.push(`${w.what}: still waiting`);
      w.said = true;
    }
    return out;
  }

  /** Plus rien en cours, ici ni dans ses portées : ni attente, ni fermeture. */
  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.isIdle()) resolve();
        else this.whenChanged.push(check);
      };
      check();
    });
  }

  private isIdle(): boolean {
    if (this.waits.size > 0) return false;
    for (const h of this.held) {
      const busy = h.scope ? !h.scope.isIdle() : h.closing !== null && h.failed === null;
      if (busy) return false;
    }
    return true;
  }

  private holdsAnything(): boolean {
    return this.waits.size > 0 || [...this.held].some((h) => !h.scope || h.scope.holdsAnything());
  }

  private changed(): void {
    for (const f of this.whenChanged.splice(0)) f();
    this.parent?.changed();
  }
}
