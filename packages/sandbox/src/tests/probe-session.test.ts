// probe-session.test.ts — à l'échéance de la sonde, celui qui la pose
// (createSandbox) abat son signal, et le backend range ce qu'il a lancé par
// le MÊME ménage borné que sa fin normale (#1243, relecture de #1249, passe 3).
// Tous systèmes : un faux conteneur et une fausse commande dont l'ÉTAT dit
// s'ils ont été fermés ou tués.

import { describe, it, expect } from 'vitest';
import { createSandbox } from '../status';
import { ProbeSession, SANDBOX_PROBE_CLEANUP_MS } from '../probe-session';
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
    const sandbox = createSandbox(
      {
        probe: async (signal, log) => {
          const session = new ProbeSession(signal, log, 100);
          session.adoptContainer(container);
          await session.until(new Promise<never>(() => undefined), "the broker's answer");
          return { state: 'available', backend: 'fake' };
        },
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: (code, fields) => logged.push({ code, fields }), deadlineMs: 50 },
    );
    const t0 = Date.now();
    expect(await sandbox.status()).toMatchObject({ code: 'SANDBOX_PROBE_TIMEOUT' });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(logged.map((l) => l.code)).toEqual(['SANDBOX_UNAVAILABLE']);
    await tick(200);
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
