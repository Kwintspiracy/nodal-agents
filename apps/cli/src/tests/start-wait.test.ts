// start-wait.test.ts — `up` stops waiting for its services as soon as one ends
// (lib/start-wait.ts). Pure promises: no process is started here. The last
// case reads up.ts as text: it proves the wiring, not what runs.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  ServiceStoppedAtStartError,
  untilReadyOrStopped,
  type ProcessEnd,
} from '../lib/start-wait.ts';

/** A promise and the hands that settle it. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settledAs = <T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
  p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

describe('up waits for its services until they are ready or one of them ends @cap:installer-et-demarrer/moteur', () => {
  it('ready first: the wait answers ready, and an end afterwards changes nothing', async () => {
    const ready = deferred<string>();
    const runner = deferred<ProcessEnd>();
    const web = deferred<ProcessEnd>();
    const wait = settledAs(
      untilReadyOrStopped(ready.promise, [
        { name: 'runner', ended: runner.promise },
        { name: 'web', ended: web.promise },
      ]),
    );
    ready.resolve('healthy');
    expect(await wait).toEqual({ value: 'healthy' });
    // Stopped later (Ctrl+C, a crash): not this wait's business, and no
    // rejection is left unhandled.
    web.resolve({ exitCode: 1 });
    await new Promise((r) => setTimeout(r, 0));
  });

  it.each(['runner', 'web'])(
    'the %s ends before it is ready: the wait stops at once, naming it and its exit code',
    async (name) => {
      const ready = deferred<void>();
      const runner = deferred<ProcessEnd>();
      const web = deferred<ProcessEnd>();
      const wait = settledAs(
        untilReadyOrStopped(ready.promise, [
          { name: 'runner', ended: runner.promise },
          { name: 'web', ended: web.promise },
        ]),
      );
      (name === 'runner' ? runner : web).resolve({ exitCode: 1 });
      const { error } = await wait;
      expect(error).toBeInstanceOf(ServiceStoppedAtStartError);
      expect(error).toMatchObject({ service: name, exitCode: 1, signal: null });
      expect((error as Error).message).toBe(
        `SERVICE_STOPPED_AT_START: the ${name} stopped during its start (exit code 1). Its log says why.`,
      );
    },
  );

  it('ended by a signal: the signal is named', async () => {
    const web = deferred<ProcessEnd>();
    const wait = settledAs(
      untilReadyOrStopped(deferred<void>().promise, [{ name: 'web', ended: web.promise }]),
    );
    web.resolve({ exitCode: undefined, signal: 'SIGKILL' });
    expect(((await wait).error as Error).message).toContain('(signal SIGKILL)');
  });

  it('an end the process handle could not report is still an end', async () => {
    const runner = deferred<ProcessEnd>();
    const wait = settledAs(
      untilReadyOrStopped(deferred<void>().promise, [{ name: 'runner', ended: runner.promise }]),
    );
    runner.reject(new Error('spawn failed'));
    expect((await wait).error).toMatchObject({ service: 'runner', exitCode: null });
  });

  it('the probes give up first (their budget): their own error comes out, not an end', async () => {
    const ready = deferred<void>();
    const wait = settledAs(
      untilReadyOrStopped(ready.promise, [
        { name: 'runner', ended: deferred<ProcessEnd>().promise },
      ]),
    );
    const timeout = new Error(
      'Service at http://127.0.0.1:3001 did not become healthy within 300000ms',
    );
    ready.reject(timeout);
    expect((await wait).error).toBe(timeout);
  });
});

describe('up uses that wait for both of its services (a scan of up.ts, not of what runs) @cap:installer-et-demarrer/moteur', () => {
  it('the readiness probes and the render check sit inside one wait that also watches the runner and the web', () => {
    const up = readFileSync(new URL('../commands/up.ts', import.meta.url), 'utf-8');
    const wait = up.indexOf('await untilReadyOrStopped(');
    const runnerProbe = up.indexOf('probes.waitForRunner(');
    const render = up.indexOf('probes.assertWebRenders(');
    const watched = up.indexOf("{ name: 'runner', ended: runnerProcess }");
    expect(wait).toBeGreaterThan(-1);
    expect(runnerProbe).toBeGreaterThan(wait);
    expect(render).toBeGreaterThan(runnerProbe);
    expect(watched).toBeGreaterThan(render);
    expect(up.indexOf("{ name: 'web', ended: webProcess }")).toBeGreaterThan(watched);
  });
});
