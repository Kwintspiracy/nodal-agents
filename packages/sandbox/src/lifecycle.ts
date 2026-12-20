// lifecycle.ts — UN propriétaire pour tout ce que le bac à sable démarre
// (#1265).
//
// La promesse du bac à sable tient en une phrase : quand la fermeture rend la
// main, tout ce qu'il a démarré est fermé ou nommé une fois, et ce qui arrive
// ensuite est fermé à son arrivée. Elle était tenue par quatre propriétaires
// (la relâche du backend, la session de la sonde, l'enrobage du proxy, le
// courtier), chacun avec sa fermeture, sa borne et sa règle « dit une fois »,
// et un ordre entre eux gardé par convention. Elle l'est ici par un seul
// registre :
//
//   - chaque départ se déclare AVANT d'être attendu (`own`), avec ce qui le
//     ferme et un RANG : la fermeture va du plus petit rang au plus grand.
//     Ce qui arrive après le début de la fermeture est fermé à l'arrivée, par
//     le registre, et n'est jamais rendu à celui qui l'a démarré ;
//   - une attente qui peut figer se déclare (`until`) : elle rend la main dès
//     la fermeture, et elle est nommée si elle n'a pas répondu à la borne.
//     C'est par elle qu'un départ encore en cours est nommé : par celui qui
//     l'attend, avec ses mots ;
//   - une portée (`scope`, la sonde) est un propriétaire tenu par le
//     propriétaire, fermé à son rang, ou plus tôt par son propre signal ;
//   - `close` : UNE fois, dans UNE borne qui part quand elle commence. Un rang
//     part quand les rangs plus petits ont fini, et au plus tard quand il ne
//     reste de la borne que ce dont il a besoin (`needsMs`). Ce qui reste à la
//     borne est dit UNE fois, ensemble, sous le code du propriétaire ;
//   - ce qui arrive après la fermeture : pendant qu'une fermeture parcourt le
//     registre, c'est elle qui l'attend et le nomme ; ensuite il est fermé
//     seul, dans une borne à lui, et dit seul s'il n'a pas pu l'être.
//
// Quand une portée et son parent se ferment en même temps, c'est la fermeture
// la plus extérieure qui parle : rien n'est dit deux fois.
//
// Rien ici ne connaît MXC : tout backend passe par là.

import type { SandboxLog } from './types';

/** La borne de la relâche d'un backend : UNE borne, qui part quand elle commence. */
export const SANDBOX_RELEASE_MS = 10_000;

/**
 * La borne du ménage de la sonde : fermer un conteneur, c'est tuer son hôte
 * et attendre sa sortie (mesuré en dizaines de millisecondes). Au-delà, ce
 * qui reste est dit, jamais attendu davantage.
 */
export const SANDBOX_PROBE_CLEANUP_MS = 10_000;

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

/** Une chose tenue : ce que c'est, son rang, et comment la fermer. */
interface Held {
  readonly what: string;
  readonly rank: number;
  readonly needsMs: number;
  readonly close: () => Promise<unknown>;
  /** Une portée : jamais nommée elle-même, c'est ce qu'elle tient qui l'est. */
  readonly scope: Owner | null;
  /** La fermeture en cours : `null` quand elle a réussi, le texte de l'échec sinon. */
  closing: Promise<string | null> | null;
  said: boolean;
}

interface Wait {
  readonly what: string;
  said: boolean;
}

export interface OwnOptions {
  /** L'ordre de fermeture : le plus petit rang d'abord. */
  readonly rank: number;
  /** Ce qu'il faut à cette chose pour se fermer : elle part au plus tard à la borne moins ceci. */
  readonly needsMs?: number;
}

export interface OwnerOptions {
  /** Le code sous lequel CE propriétaire dit ce qu'il n'a pas pu fermer. */
  readonly failedCode: string;
  readonly boundMs: number;
  /**
   * Où le dire. Un propriétaire racine peut le recevoir à sa fermeture
   * (`close`) : la relâche d'un backend reçoit le journal de qui la demande.
   */
  readonly log?: SandboxLog;
  /** Fermé dès que ce signal tombe (la sonde, à son échéance). */
  readonly signal?: AbortSignal;
}

export class Owner {
  private readonly controller = new AbortController();
  private readonly held = new Set<Held>();
  private readonly waits = new Set<Wait>();
  private readonly failures = new Map<Held, string>();
  private closing: Promise<void> | undefined;
  /** Les rangs fermés, dans la borne : ce qu'attend le rang suivant du parent. */
  private ranksDone: Promise<void> = Promise.resolve();
  private walked = false;
  private log: SandboxLog | undefined;
  private readonly whenChanged: (() => void)[] = [];

  constructor(
    private readonly opts: OwnerOptions,
    /** La portée de qui : posé avant tout, son signal pouvant déjà être tombé. */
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
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
  }

  /**
   * `starting` est à ce propriétaire dès maintenant. Ce qu'il rend est fermé
   * par `close` à la fermeture, ou à l'arrivée s'il arrive après : la promesse
   * rejette alors avec la raison de la fermeture, et la chose n'est jamais
   * rendue. `endsBy` : la chose finit d'elle-même (une commande qui sort), et
   * n'est alors plus à fermer.
   */
  own<T>(
    what: string,
    starting: Promise<T>,
    close: (value: T) => Promise<unknown>,
    opts: OwnOptions & { readonly endsBy?: (value: T) => Promise<unknown> },
  ): Promise<T> {
    return starting.then((value) => {
      this.hold(what, opts, () => close(value), null, opts.endsBy?.(value));
      this.assertOpen();
      return value;
    });
  }

  /** Attend `work`, sauf fermeture ; une attente sans réponse à la borne est nommée. */
  until<T>(work: Promise<T>, what: string): Promise<T> {
    const w: Wait = { what, said: false };
    this.waits.add(w);
    const settled = work.finally(() => {
      this.waits.delete(w);
      this.changed();
    });
    const s = this.controller.signal;
    if (s.aborted) {
      settled.catch(() => undefined);
      return Promise.reject(s.reason);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(s.reason);
      s.addEventListener('abort', onAbort, { once: true });
      settled.then(
        (value) => {
          s.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (e: unknown) => {
          s.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  /**
   * Une portée : un propriétaire tenu par celui-ci, à `rank`, fermé avec lui,
   * ou plus tôt quand son `signal` tombe. Elle dit seule ce qu'elle n'a pas
   * rangé, sous son code, sauf quand une fermeture qui la contient est en
   * cours : c'est alors celle-là qui le dit.
   */
  scope(what: string, rank: number, opts: OwnerOptions): Owner {
    const child = new Owner(opts, this);
    this.hold(
      what,
      { rank },
      () => {
        void child.close(this.signal.reason);
        return child.ranksDone;
      },
      child,
    );
    return child;
  }

  /** LA fermeture : une fois, dans sa borne, et ce qui reste est dit une fois. */
  close(reason?: unknown, log?: SandboxLog): Promise<void> {
    if (log) this.log ??= log;
    return (this.closing ??= this.walk(reason));
  }

  private hold(
    what: string,
    opts: OwnOptions,
    close: () => Promise<unknown>,
    scope: Owner | null,
    endsBy?: Promise<unknown>,
  ): void {
    const h: Held = {
      what,
      rank: opts.rank,
      needsMs: opts.needsMs ?? 0,
      close,
      scope,
      closing: null,
      said: false,
    };
    this.held.add(h);
    void endsBy?.then(() => {
      if (h.closing) return;
      this.held.delete(h);
      this.changed();
    });
    this.changed();
    if (this.controller.signal.aborted) this.closeLate(h);
  }

  private shut(h: Held): Promise<string | null> {
    return (h.closing ??= h.close().then(
      () => {
        // Une portée dont les rangs ont rendu la main dans sa borne peut
        // tenir encore ce qui n'a pas fini : elle reste tenue, pour être dite.
        if (h.scope && !h.scope.isEmpty()) return null;
        this.held.delete(h);
        this.changed();
        return null;
      },
      (e: unknown) => {
        this.failures.set(h, textOf(e));
        this.changed();
        return textOf(e);
      },
    ));
  }

  private async walk(reason: unknown): Promise<void> {
    this.controller.abort(reason ?? new Error('closed'));
    const boundMs = this.opts.boundMs;
    const bound = boundOf(boundMs);
    const timers: { clear: () => void }[] = [bound];
    const byRank = new Map<number, Held[]>();
    for (const h of this.held) byRank.set(h.rank, [...(byRank.get(h.rank) ?? []), h]);
    let lower: Promise<unknown> = Promise.resolve();
    for (const rank of [...byRank.keys()].sort((a, b) => a - b)) {
      const these = byRank.get(rank) ?? [];
      const latest = boundOf(Math.max(0, boundMs - Math.max(0, ...these.map((h) => h.needsMs))));
      timers.push(latest);
      const go = Promise.race([lower, latest.reached]);
      lower = go.then(() => Promise.all(these.map((h) => this.shut(h))));
    }
    this.ranksDone = Promise.race([lower, bound.reached]).then(() => undefined);
    await Promise.race([Promise.all([lower, this.idle()]), bound.reached]);
    for (const t of timers) t.clear();
    this.walked = true;
    if (this.speaker() === this) this.say(`not ended within ${boundMs / 1000} s`);
  }

  /** Ce qui arrive après le début de la fermeture : fermé à l'arrivée. */
  private closeLate(h: Held): void {
    const shut = this.shut(h);
    // Une fermeture en cours l'attend et le nommera.
    if (this.speaker().isWalking()) return;
    void (async (): Promise<void> => {
      const bound = boundOf(this.opts.boundMs);
      const failed = await Promise.race([
        shut,
        bound.reached.then(() => `not ended within ${this.opts.boundMs / 1000} s`),
      ]);
      bound.clear();
      if (failed === null || h.said || h.scope) return;
      h.said = true;
      this.tell([`${h.what}: ${failed}`]);
    })();
  }

  private isWalking(): boolean {
    return this.closing !== undefined && !this.walked;
  }

  /** Qui parle pour ce propriétaire : la fermeture en cours la plus extérieure, sinon lui. */
  private speaker(): Owner {
    let found: Owner | null = null;
    for (let o = this.parent; o; o = o.parent) if (o.isWalking()) found = o;
    return found ?? this;
  }

  /** Dit, une fois, ce que ce propriétaire et ses portées n'ont pas rangé. */
  private say(notEnded: string): void {
    const remaining = this.leftovers(notEnded);
    if (remaining.length > 0) this.tell(remaining);
  }

  private tell(remaining: string[]): void {
    if (!this.log) {
      // Un propriétaire sans journal est une faute de câblage : elle se voit.
      throw new Error(`${this.opts.failedCode}: no log to say ${remaining.join('; ')}`);
    }
    this.log(this.opts.failedCode, { remaining });
  }

  private leftovers(notEnded: string): string[] {
    const out: string[] = [];
    for (const h of [...this.held].sort((a, b) => a.rank - b.rank)) {
      if (h.scope) {
        out.push(...h.scope.leftovers(notEnded));
        continue;
      }
      if (h.said) continue;
      h.said = true;
      out.push(`${h.what}: ${this.failures.get(h) ?? notEnded}`);
    }
    for (const w of this.waits) {
      if (w.said) continue;
      w.said = true;
      out.push(`${w.what}: still waiting`);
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
      if (h.scope ? !h.scope.isIdle() : h.closing !== null && !this.failures.has(h)) return false;
    }
    return true;
  }

  private isEmpty(): boolean {
    for (const h of this.held) if (!h.scope || !h.scope.isEmpty()) return false;
    return this.waits.size === 0;
  }

  private changed(): void {
    for (const f of this.whenChanged.splice(0)) f();
    this.parent?.changed();
  }
}
