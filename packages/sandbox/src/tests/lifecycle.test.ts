// lifecycle.test.ts — LE propriétaire de ce que le bac à sable démarre
// (#1265). Une propriété, prouvée sur de fausses ressources : quand la
// fermeture rend la main, tout ce qui a été démarré est fermé ou nommé UNE
// fois, et ce qui arrive ensuite est fermé à son arrivée.
//
// Aucune horloge réelle n'est lue : les bornes sont des minuteries que le
// test fait avancer (`vi.useFakeTimers`), et l'ordre se prouve par les
// événements (ce qui a été fermé avant quoi).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Owner, SANDBOX_PROBE_CLEANUP_MS, SANDBOX_RELEASE_MS } from '../lifecycle';

interface Logged {
  code: string;
  fields: Record<string, unknown>;
}

/** Une ressource dont l'état dit si elle est fermée ; sa fermeture peut figer ou échouer. */
interface Fake {
  readonly name: string;
  closed: boolean;
  close(): Promise<void>;
}

function fake(name: string, events: string[], how: 'closes' | 'hangs' | 'fails' = 'closes'): Fake {
  const f: Fake = {
    name,
    closed: false,
    close: () => {
      events.push(`close ${name}`);
      if (how === 'hangs') return new Promise<void>(() => undefined);
      if (how === 'fails') return Promise.reject(new Error(`${name} refused to close`));
      f.closed = true;
      return Promise.resolve();
    },
  };
  return f;
}

/** Une arrivée pilotée par le test : `arrive()` la livre. */
function later<T>(): { promise: Promise<T>; arrive: (value: T) => void } {
  let arrive: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => (arrive = r));
  return { promise, arrive };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('one owner for everything the sandbox starts (#1265) @cap:executer-une-commande/moteur', () => {
  it('before, during and after the close, and past its bound: each thing is closed or named once, and what arrives later is closed on arrival', async () => {
    const events: string[] = [];
    const logged: Logged[] = [];
    const log = (code: string, fields: Record<string, unknown>): void =>
      void logged.push({ code, fields });
    const owner = new Owner({ log, failedCode: 'RELEASE_FAILED', boundMs: 1_000 });
    const probeAbort = new AbortController();
    const probe = owner.scope('the probe', 1, {
      log,
      failedCode: 'PROBE_FAILED',
      boundMs: 1_000,
      signal: probeAbort.signal,
    });

    // BEFORE the close.
    const proxy = fake('proxy', events);
    await owner.own('the proxy', Promise.resolve(proxy), (p) => p.close(), { rank: 0 });
    const stuck = fake('stuck', events, 'hangs');
    await owner.own('the stuck one', Promise.resolve(stuck), (s) => s.close(), {
      rank: 2,
      needsMs: 100,
    });
    const refusing = fake('refusing', events, 'fails');
    await owner.own('the refusing one', Promise.resolve(refusing), (s) => s.close(), {
      rank: 2,
      needsMs: 100,
    });
    const container = fake('container', events);
    await probe.own('the container', Promise.resolve(container), (c) => c.close(), { rank: 1 });
    const hostStuck = fake('host', events, 'hangs');
    await probe.own('the host', Promise.resolve(hostStuck), (c) => c.close(), { rank: 1 });
    // A command that ends by itself before the close: nothing to close, nothing to say.
    const ended = later<void>();
    const command = fake('command', events);
    await probe.own('a command', Promise.resolve(command), (c) => c.close(), {
      rank: 0,
      endsBy: () => ended.promise,
    });
    ended.arrive();
    await flush();
    // A wait that never answers, and one that answers during the close.
    const neverAnswers = probe.until(
      new Promise<void>(() => undefined),
      'an answer that never comes',
    );
    neverAnswers.catch(() => undefined);
    const answersLater = later<void>();
    const answering = probe.until(answersLater.promise, 'an answer that comes');
    answering.catch(() => undefined);
    // DURING: started before the close, arriving while it runs.
    const duringOk = later<Fake>();
    const duringOkStart = owner.own('the late one', duringOk.promise, (f) => f.close(), {
      rank: 0,
    });
    duringOkStart.catch(() => undefined);
    const duringStuck = later<Fake>();
    const duringStuckStart = probe.own(
      'the late stuck one',
      duringStuck.promise,
      (f) => f.close(),
      { rank: 1 },
    );
    duringStuckStart.catch(() => undefined);

    let returned = false;
    const closing = owner.close(new Error('released')).then(() => (returned = true));
    // A wait rejects at once with the reason of the close.
    await expect(neverAnswers).rejects.toThrow('released');
    const lateOk = fake('late ok', events);
    duringOk.arrive(lateOk);
    const lateStuck = fake('late stuck', events, 'hangs');
    duringStuck.arrive(lateStuck);
    answersLater.arrive();
    await flush();
    expect({ lateOk: lateOk.closed, returned }).toEqual({ lateOk: true, returned: false });

    await vi.advanceTimersByTimeAsync(1_000);
    await closing;

    expect({
      proxy: proxy.closed,
      container: container.closed,
      lateOk: lateOk.closed,
      command: command.closed,
    }).toEqual({ proxy: true, container: true, lateOk: true, command: false });
    // Said once, together, by the outermost close; the probe did not speak.
    expect(logged).toEqual([
      {
        code: 'RELEASE_FAILED',
        fields: {
          remaining: [
            'the host: not ended within 1 s',
            'the late stuck one: not ended within 1 s',
            'an answer that never comes: still waiting',
            'the stuck one: not ended within 1 s',
            'the refusing one: refusing refused to close',
          ],
        },
      },
    ]);

    // AFTER the close, and past its bound.
    const afterOk = fake('after ok', events);
    const afterOkStart = owner.own('the after one', Promise.resolve(afterOk), (f) => f.close(), {
      rank: 0,
    });
    await expect(afterOkStart).rejects.toThrow('released');
    expect(afterOk.closed).toBe(true);
    const afterStuck = fake('after stuck', events, 'hangs');
    probe
      .own('the after stuck one', Promise.resolve(afterStuck), (f) => f.close(), { rank: 1 })
      .catch(() => undefined);
    await flush();
    expect(events).toContain('close after stuck');
    await vi.advanceTimersByTimeAsync(999);
    expect(logged).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    // Named alone, once, by the scope it arrived in; nothing named again.
    expect(logged.slice(1)).toEqual([
      {
        code: 'PROBE_FAILED',
        fields: { remaining: ['the after stuck one: not ended within 1 s'] },
      },
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(logged).toHaveLength(2);
    expect(events.filter((e) => e === 'close stuck')).toHaveLength(1);
  });

  it('closes by rank: a rank starts when the smaller ranks have closed', async () => {
    const events: string[] = [];
    const owner = new Owner({ log: () => undefined, failedCode: 'F', boundMs: 1_000 });
    const second = later<void>();
    for (const [what, rank] of [
      ['c', 2],
      ['a', 0],
      ['b', 1],
    ] as const) {
      await owner.own(
        what,
        Promise.resolve(what),
        () => {
          events.push(`close ${what}`);
          return what === 'b' ? second.promise : Promise.resolve();
        },
        { rank },
      );
    }
    const closing = owner.close();
    await flush();
    expect(events).toEqual(['close a', 'close b']);
    second.arrive();
    await flush();
    expect(events).toEqual(['close a', 'close b', 'close c']);
    await closing;
  });

  it('a rank whose smaller ranks never close still starts when only its need is left of the bound', async () => {
    const events: string[] = [];
    const owner = new Owner({ log: () => undefined, failedCode: 'F', boundMs: 1_000 });
    await owner.own(
      'stuck',
      Promise.resolve(0),
      () => {
        events.push('close stuck');
        return new Promise(() => undefined);
      },
      { rank: 1 },
    );
    await owner.own(
      'broker',
      Promise.resolve(0),
      () => {
        events.push('close broker');
        return Promise.resolve();
      },
      { rank: 2, needsMs: 300 },
    );
    const closing = owner.close();
    await vi.advanceTimersByTimeAsync(699);
    expect(events).toEqual(['close stuck']);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['close stuck', 'close broker']);
    await vi.advanceTimersByTimeAsync(300);
    await closing;
  });

  it('a scope closed by its own signal speaks alone, under its code, and a later close of its owner does not say it again', async () => {
    const logged: Logged[] = [];
    const log = (code: string, fields: Record<string, unknown>): void =>
      void logged.push({ code, fields });
    const owner = new Owner({ log, failedCode: 'RELEASE_FAILED', boundMs: 500 });
    const abort = new AbortController();
    const probe = owner.scope('the probe', 1, {
      log,
      failedCode: 'PROBE_FAILED',
      boundMs: 200,
      signal: abort.signal,
    });
    await probe.own('the container', Promise.resolve(0), () => new Promise(() => undefined), {
      rank: 1,
    });
    abort.abort(new Error('deadline'));
    await vi.advanceTimersByTimeAsync(200);
    expect(logged).toEqual([
      { code: 'PROBE_FAILED', fields: { remaining: ['the container: not ended within 0.2 s'] } },
    ]);
    const closing = owner.close();
    await vi.advanceTimersByTimeAsync(500);
    await closing;
    expect(logged).toHaveLength(1);
  });

  it('a scope still closing when its owner closes is spoken for by the owner, once', async () => {
    const logged: Logged[] = [];
    const log = (code: string, fields: Record<string, unknown>): void =>
      void logged.push({ code, fields });
    const owner = new Owner({ log, failedCode: 'RELEASE_FAILED', boundMs: 1_000 });
    const abort = new AbortController();
    const probe = owner.scope('the probe', 1, {
      log,
      failedCode: 'PROBE_FAILED',
      boundMs: 500,
      signal: abort.signal,
    });
    await probe.own('the container', Promise.resolve(0), () => new Promise(() => undefined), {
      rank: 1,
    });
    abort.abort(new Error('deadline'));
    const closing = owner.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    expect(logged).toEqual([
      {
        code: 'RELEASE_FAILED',
        fields: { remaining: ['the container: not ended within 1 s'] },
      },
    ]);
  });

  it('nothing left: nothing said, and the close does not wait for its bound', async () => {
    const logged: string[] = [];
    const owner = new Owner({ log: (c) => logged.push(c), failedCode: 'F', boundMs: 1_000 });
    await owner.own('x', Promise.resolve(0), () => Promise.resolve(), { rank: 0 });
    let returned = false;
    void owner.close().then(() => (returned = true));
    await flush();
    expect({ returned, logged }).toEqual({ returned: true, logged: [] });
  });

  it('a closed owner starts nothing: assertOpen throws the reason of the close; a second close is the first', async () => {
    const owner = new Owner({ log: () => undefined, failedCode: 'F', boundMs: 1_000 });
    const first = owner.close(new Error('SANDBOX_RELEASED: released'));
    expect(owner.close()).toBe(first);
    expect(() => owner.assertOpen()).toThrow('SANDBOX_RELEASED: released');
    await first;
  });

  it('the bounds are 10 s', () => {
    expect({ release: SANDBOX_RELEASE_MS, probe: SANDBOX_PROBE_CLEANUP_MS }).toEqual({
      release: 10_000,
      probe: 10_000,
    });
  });
});
