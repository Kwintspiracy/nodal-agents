// service-exit.test.ts — a service that exits while `up` waits for it to be
// healthy is said at once, with its name and exit code, instead of after the
// whole health budget (five minutes by default).
//
// Why it is here: a server (the runner, the dashboard) ends its start when it
// cannot hold the other loopback address of its own port (a twin another
// program took between `up`'s check and the server's start), with an exit code
// `up` reads. That has to reach the person now, and named, not as a timeout.

import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { ServiceExitedError, exitedDuringStart } from '../lib/processes.ts';

describe('a service that exits during the start @cap:installer-et-demarrer/moteur', () => {
  it('rejects with the service and its exit code as soon as it exits', async () => {
    const child = execa(process.execPath, ['-e', 'process.exit(3)'], { reject: false });
    const watch = exitedDuringStart(child, 'runner');
    const started = Date.now();
    const err = await watch.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceExitedError);
    expect(err).toMatchObject({ service: 'runner', exitCode: 3, twinReason: null });
    expect((err as Error).message).toBe('runner exited during the start (exit code 3)');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("a loopback twin's exit code is read and said: what happened, the reason and the code", async () => {
    const child = execa(process.execPath, ['-e', 'process.exit(73)'], { reject: false });
    const err = await exitedDuringStart(child, 'web').promise.catch((e: unknown) => e);
    expect(err).toMatchObject({ service: 'web', exitCode: 73, twinReason: 'LOOPBACK_TWIN_IN_USE' });
    expect((err as Error).message).toBe(
      'web exited during the start: another program listens on the other loopback address of its port (LOOPBACK_TWIN_IN_USE, exit code 73)',
    );
  });

  it('once the start is over, a later exit is not a start failure: nothing rejects', async () => {
    const child = execa(process.execPath, ['-e', 'setTimeout(() => process.exit(4), 200)'], {
      reject: false,
    });
    const watch = exitedDuringStart(child, 'web');
    watch.startOver();
    let settled = false;
    void watch.promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    await child;
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
  });
});
