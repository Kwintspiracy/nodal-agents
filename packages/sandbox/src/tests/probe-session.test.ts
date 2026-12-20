// probe-session.test.ts — à l'échéance de la sonde, celui qui la pose
// (createSandbox) abat son signal, et le backend range ce qu'il a lancé par
// le MÊME ménage borné que sa fin normale (#1243, relecture de #1249, passe 3).
// Tous systèmes : un faux conteneur et une fausse commande dont l'ÉTAT dit
// s'ils ont été fermés ou tués.

import { describe, it, expect } from 'vitest';
import { createSandbox } from '../status';
import { connect } from 'node:net';
import { ProbeSession, SANDBOX_PROBE_CLEANUP_MS, releaseWithin } from '../probe-session';
import { startNodalProxy } from '../proxy';
import type { JobContainer, ProcessEnd, SandboxStatus, StartedProcess } from '../types';

/** Un conteneur dont l'état dit s'il est fermé ; sa fermeture peut ne jamais rendre. */
function fakeContainer(opts: { closeHangs?: boolean } = {}): JobContainer & { closed: boolean } {
  const c = {
    closed: false,
    alive: true,
    start: () => Promise.reject(new Error('not used')),
    close: () => {
      if (opts.closeHangs) return new Promise<void>(() => undefined);
      c.closed = true;
      c.alive = false;
      return Promise.resolve();
    },
  };
  return c;
}

/** Une commande qui tourne jusqu'à ce qu'on la tue : son état dit si elle l'a été. */
function fakeCommand(): StartedProcess & { killed: boolean } {
  let end: (e: ProcessEnd) => void = () => undefined;
  const proc = {
    killed: false,
    stdin: null,
    stdout: null,
    stderr: null,
    done: new Promise<ProcessEnd>((r) => (end = r)),
    spawned: Promise.resolve(null),
    kill: () => {
      proc.killed = true;
      end({ kind: 'signal' });
    },
  };
  return proc;
}

const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the probe deadline aborts the probe, and its one bounded cleanup puts away what it started (#1243) @cap:executer-une-commande/moteur', () => {
  it('a probe stuck waiting on its command: at the deadline its signal is aborted, the command killed, the container closed; nothing left to say', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const container = fakeContainer();
    const command = fakeCommand();
    let seen: AbortSignal | undefined;
    const sandbox = createSandbox(
      {
        probe: async (signal, log) => {
          seen = signal;
          const session = new ProbeSession(signal, log);
          try {
            session.adoptContainer(container);
            session.adoptProcess(command);
            await session.until(command.done, 'a probe command');
            return { state: 'available', backend: 'fake' };
          } catch (e) {
            if (signal.aborted) throw signal.reason;
            throw e;
          } finally {
            void session.cleanup();
          }
        },
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: (code, fields) => logged.push({ code, fields }), deadlineMs: 50 },
    );
    expect(await sandbox.status()).toMatchObject({
      state: 'unavailable',
      code: 'SANDBOX_PROBE_TIMEOUT',
    });
    await tick(20);
    expect(seen?.aborted).toBe(true);
    expect(command.killed).toBe(true);
    expect(container.closed).toBe(true);
    // Une sonde qui a suivi son signal n'est pas « en retard », et son ménage a tout rangé.
    expect(logged.map((l) => l.code)).toEqual(['SANDBOX_UNAVAILABLE']);
  });

  it('a probe whose code is stuck where nothing listens to the signal: the cleanup still starts at the abort, by itself', async () => {
    const container = fakeContainer();
    const command = fakeCommand();
    const sandbox = createSandbox(
      {
        probe: async (signal, log) => {
          const session = new ProbeSession(signal, log);
          session.adoptContainer(container);
          session.adoptProcess(command);
          return new Promise<SandboxStatus>(() => undefined);
        },
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: () => undefined, deadlineMs: 50 },
    );
    expect(await sandbox.status()).toMatchObject({ code: 'SANDBOX_PROBE_TIMEOUT' });
    await tick(20);
    expect(command.killed).toBe(true);
    expect(container.closed).toBe(true);
  });

  it('a cleanup that hangs is bounded, and what it could not do is said; the state did not wait for it', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const container = fakeContainer({ closeHangs: true });
    let session: ProbeSession | undefined;
    const sandbox = createSandbox(
      {
        probe: async (signal, log) => {
          session = new ProbeSession(signal, log, 100);
          try {
            session.adoptContainer(container);
            await session.until(new Promise<never>(() => undefined), "the broker's answer");
            return { state: 'available', backend: 'fake' };
          } finally {
            // A probe that ends only once its cleanup has: the state can come
            // back before the cleanup only through the deadline.
            await session.cleanup();
          }
        },
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: (code, fields) => logged.push({ code, fields }), deadlineMs: 50 },
    );
    expect(await sandbox.status()).toMatchObject({ code: 'SANDBOX_PROBE_TIMEOUT' });
    // The order, by the events: when the state comes back, the cleanup has not
    // said its line yet.
    expect(logged.map((l) => l.code)).toEqual(['SANDBOX_UNAVAILABLE']);
    await session?.cleanup();
    expect(logged.slice(1)).toEqual([
      {
        code: 'SANDBOX_PROBE_CLEANUP_FAILED',
        fields: {
          remaining: [
            'the probe container: not ended within 0.1 s',
            "the broker's answer: still waiting",
          ],
        },
      },
    ]);
  });

  it('a container that arrives after the abort is closed as soon as it arrives', async () => {
    const abort = new AbortController();
    const session = new ProbeSession(abort.signal, () => undefined);
    let answer: (c: JobContainer) => void = () => undefined;
    const late = fakeContainer();
    const waiting = session.until(
      new Promise<JobContainer>((r) => (answer = r)),
      "the broker's answer",
      (c) => session.adoptContainer(c),
    );
    abort.abort(new Error('deadline'));
    await expect(waiting).rejects.toThrow('deadline');
    expect(late.closed).toBe(false);
    answer(late);
    await tick(10);
    expect(late.closed).toBe(true);
  });

  it('the normal end goes through the same cleanup: the container closed, nothing logged', async () => {
    const logged: string[] = [];
    const container = fakeContainer();
    const command = fakeCommand();
    const status = await createSandbox(
      {
        probe: async (signal, log) => {
          const session = new ProbeSession(signal, log);
          try {
            session.adoptContainer(container);
            session.adoptProcess(command);
            return { state: 'available', backend: 'fake' };
          } finally {
            void session.cleanup();
          }
        },
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: (code) => logged.push(code) },
    ).status();
    expect(status).toEqual({ state: 'available', backend: 'fake' });
    await tick(10);
    expect(container.closed).toBe(true);
    expect(command.killed).toBe(true);
    expect(logged).toEqual(['SANDBOX_ACTIVE']);
  });

  it('the cleanup bound is 10 s', () => {
    expect(SANDBOX_PROBE_CLEANUP_MS).toBe(10_000);
  });
});

describe('releaseWithin — ONE bound from the start of the release, the proxy closed at once, what is left said ONCE (#1243) @cap:executer-une-commande/moteur', () => {
  it('a probe cleanup that eats its bound and a stuck broker: the proxy refuses at once, and one log at the bound names everything', async () => {
    const logged: { code: string; fields: Record<string, unknown>; at: number }[] = [];
    const log = (code: string, fields: Record<string, unknown>): void =>
      void logged.push({ code, fields, at: Date.now() });
    const relay = await startNodalProxy([]);
    const port = Number(new URL(relay.url).port);
    const abort = new AbortController();
    const session = new ProbeSession(abort.signal, log, 500);
    session.adoptContainer(fakeContainer({ closeHangs: true }));
    // What had happened when: read on the events, and on timers of this
    // process, which fire in the order of their due times however late they
    // all are. Never on a measured duration against a constant.
    let cleanupEnded = false;
    let loopTurned = false;
    let proxyClosedBeforeLoopTurned: boolean | undefined;
    let refusesOnceClosed: Promise<boolean> | undefined;
    const brokerClosed: { cleanupEnded?: boolean; past600ms?: boolean } = {};
    let past600ms = false;
    let past900ms = false;
    let past1200ms = false;
    const marks: ReturnType<typeof setTimeout>[] = [];
    try {
      abort.abort(new Error('deadline'));
      void session.cleanup().then(() => (cleanupEnded = true));
      // Created before the release, so it is due before the release's bound
      // (1 s) however late the loop runs.
      marks.push(setTimeout(() => (past900ms = true), 900));
      // Armed in the same turn as the call: it runs at the first turn of the
      // loop after it, before any timer or I/O of the release.
      setImmediate(() => (loopTurned = true));
      const releasing = releaseWithin(
        {
          now: [
            {
              what: 'the sandbox proxy',
              close: () => {
                proxyClosedBeforeLoopTurned = !loopTurned;
                const closed = relay.close();
                // Asked once its close has returned; the step does not wait
                // for it (its time would enter the release's bound).
                refusesOnceClosed = closed.then(() => refuses(port));
                return closed;
              },
            },
          ],
          session,
          after: [
            {
              what: 'the sandbox broker',
              close: () => {
                brokerClosed.cleanupEnded = cleanupEnded;
                brokerClosed.past600ms = past600ms;
                return new Promise<void>(() => undefined);
              },
            },
          ],
          afterNeedsMs: 300,
        },
        log,
        1_000,
      );
      // Between the probe cleanup's bound (0.5 s) and the latest start of the
      // broker (1 s - 0.3 s); between the release's bound (1 s) and a bound
      // that would start only once the cleanup has ended (1.5 s).
      marks.push(setTimeout(() => (past600ms = true), 600));
      marks.push(setTimeout(() => (past1200ms = true), 1_200));
      await releasing;
      // ONE bound, from the start of the release: it waited for it, and no
      // longer.
      expect(past900ms).toBe(true);
      expect(past1200ms).toBe(false);
      // The proxy waits for no one: closed before the first turn of the loop
      // after the call; and once its close has returned, its port refuses.
      expect(proxyClosedBeforeLoopTurned).toBe(true);
      expect(await refusesOnceClosed).toBe(true);
      // The broker was closed as soon as the probe cleanup ended (its 0.5 s
      // bound), not at the latest.
      expect(brokerClosed).toEqual({ cleanupEnded: true, past600ms: false });
      // Said once, together; the probe cleanup did not speak on its own.
      expect(logged.map((l) => [l.code, l.fields])).toEqual([
        [
          'SANDBOX_RELEASE_FAILED',
          {
            remaining: [
              'the probe container: not ended within 1 s',
              'the sandbox broker: not ended within 1 s',
            ],
          },
        ],
      ]);
    } finally {
      for (const m of marks) clearTimeout(m);
      await relay.close();
    }
  });

  it('a probe cleanup that never ends: the broker is still closed in time, when only its need is left of the bound', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const abort = new AbortController();
    // Its own bound is longer than the release's: it is not done at the release's bound.
    const session = new ProbeSession(
      abort.signal,
      (code, fields) => logged.push({ code, fields }),
      5_000,
    );
    session.adoptContainer(fakeContainer({ closeHangs: true }));
    abort.abort(new Error('deadline'));
    let cleanupEnded = false;
    void session.cleanup().then(() => (cleanupEnded = true));
    let cleanupEndedWhenBrokerClosed: boolean | undefined;
    const started = Date.now();
    let brokerClosedAfter = -1;
    await releaseWithin(
      {
        now: [],
        session,
        after: [
          {
            what: 'the sandbox broker',
            close: () => {
              brokerClosedAfter = Date.now() - started;
              cleanupEndedWhenBrokerClosed = cleanupEnded;
              return Promise.resolve();
            },
          },
        ],
        afterNeedsMs: 400,
      },
      (code, fields) => logged.push({ code, fields }),
      1_000,
    );
    // Its latest start is 1 s - afterNeedsMs (0.4 s) = 0.6 s after the release
    // began; 50 ms below it, far wider than a timer firing early.
    expect(brokerClosedAfter).toBeGreaterThanOrEqual(550);
    // It did not wait for the probe cleanup (its 5 s bound).
    expect(cleanupEndedWhenBrokerClosed).toBe(false);
    expect(logged).toEqual([
      {
        code: 'SANDBOX_RELEASE_FAILED',
        fields: { remaining: ['the probe container: not ended within 1 s'] },
      },
    ]);
  });

  it('a probe cleanup that already spoke before the release: what it named is not named again', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const log = (code: string, fields: Record<string, unknown>): void =>
      void logged.push({ code, fields });
    const abort = new AbortController();
    const session = new ProbeSession(abort.signal, log, 200);
    session.adoptContainer(fakeContainer({ closeHangs: true }));
    abort.abort(new Error('deadline'));
    // The cleanup reaches its own bound and says it, before any release.
    await new Promise((r) => setTimeout(r, 300));
    await releaseWithin({ now: [], session, after: [], afterNeedsMs: 0 }, log, 500);
    expect(logged).toEqual([
      {
        code: 'SANDBOX_PROBE_CLEANUP_FAILED',
        fields: { remaining: ['the probe container: not ended within 0.2 s'] },
      },
    ]);
  });

  it('a probe wait that answers after the cleanup but before the bound: the release waits for it, and has nothing to say', async () => {
    const logged: string[] = [];
    const abort = new AbortController();
    const session = new ProbeSession(abort.signal, (code) => logged.push(code), 1_000);
    const late = new Promise<void>((r) => setTimeout(r, 200));
    void session.until(late, 'starting the sandbox proxy').catch(() => undefined);
    abort.abort(new Error('deadline'));
    const started = Date.now();
    await releaseWithin(
      { now: [], session, after: [], afterNeedsMs: 0 },
      (code) => logged.push(code),
      1_000,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(logged).toEqual([]);
  });

  it('a probe wait that never answers: named once at the bound, as still waiting', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const abort = new AbortController();
    const session = new ProbeSession(
      abort.signal,
      (code, fields) => logged.push({ code, fields }),
      1_000,
    );
    void session
      .until(new Promise<void>(() => undefined), 'loading the MXC SDK')
      .catch(() => undefined);
    abort.abort(new Error('deadline'));
    await releaseWithin(
      { now: [], session, after: [], afterNeedsMs: 0 },
      (code, fields) => logged.push({ code, fields }),
      300,
    );
    expect(logged).toEqual([
      {
        code: 'SANDBOX_RELEASE_FAILED',
        fields: { remaining: ['loading the MXC SDK: still waiting'] },
      },
    ]);
  });

  it('nothing left: nothing said', async () => {
    const logged: string[] = [];
    await releaseWithin(
      { now: [{ what: 'x', close: () => Promise.resolve() }], after: [], afterNeedsMs: 0 },
      (code) => logged.push(code),
      200,
    );
    expect(logged).toEqual([]);
  });
});

/** Le port refuse-t-il une connexion ? Une tentative : la fermeture est déjà attendue. */
function refuses(port: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    const s = connect(port, '127.0.0.1');
    s.once('connect', () => {
      s.destroy();
      done(false);
    });
    s.once('error', () => done(true));
  });
}
