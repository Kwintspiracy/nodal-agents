// service-exit.test.ts — a service that exits while `up` waits for it to be
// healthy is said at once, with its name and exit code, instead of after the
// whole health budget (five minutes by default).
//
// Why it is here: a server (the runner, the dashboard) ends its start when it
// cannot hold the other loopback address of its own port (a twin another
// program took between `up`'s check and the server's start), with an exit code
// `up` reads. That has to reach the person now, and named, not as a timeout.

import { execa } from 'execa';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import { conflictSaidByServer, findFreePort } from '../lib/ports.ts';
import { ServiceExitedError, exitedDuringStart } from '../lib/processes.ts';

const CLI_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Measured by the product's own probe: skipped only where nobody can listen
// on ::1, with the system's answer in the title.
const V6_ABSENT = await ipv6LoopbackNotice();
const V6 = V6_ABSENT === null;

/**
 * A free port for the other services, away from the ephemeral range: a port
 * next to one the system just gave out is the next one it gives to another
 * test file running alongside.
 */
function quietPort(service: 'web' | 'runner' | 'postgres'): Promise<number> {
  return findFreePort(service, 40_000 + Math.floor(Math.random() * 8_000));
}

/** A port free on 127.0.0.1, taken on [::1] only, by this test. */
async function holdV6Only(): Promise<{ port: number; close: () => Promise<void> }> {
  for (;;) {
    const probe = createServer();
    const port = await new Promise<number>((r) =>
      probe.listen(0, '127.0.0.1', () => r((probe.address() as { port: number }).port)),
    );
    await new Promise<void>((r) => probe.close(() => r()));
    const s = createServer();
    const ok = await new Promise<boolean>((r) => {
      s.once('error', () => r(false));
      s.listen({ host: '::1', port, ipv6Only: true }, () => r(true));
    });
    if (ok) return { port, close: () => new Promise<void>((r) => s.close(() => r())) };
  }
}

/** Every non-test .ts file under apps/cli/src. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'tests' ? [] : sources(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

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

  it('each of the three twin codes is read as its own reason, and said with it', () => {
    const said = [71, 73, 74].map((code) => {
      const e = new ServiceExitedError('runner', code);
      return [code, e.twinReason, e.message];
    });
    expect(said).toEqual([
      [
        71,
        'LOOPBACK_TWIN_UNAVAILABLE',
        'runner exited during the start: the other loopback address of its port cannot be listened on (LOOPBACK_TWIN_UNAVAILABLE, exit code 71)',
      ],
      [
        73,
        'LOOPBACK_TWIN_IN_USE',
        'runner exited during the start: another program listens on the other loopback address of its port (LOOPBACK_TWIN_IN_USE, exit code 73)',
      ],
      [
        74,
        'LOOPBACK_TWIN_LOST',
        'runner exited during the start: it lost the other loopback address of its port (LOOPBACK_TWIN_LOST, exit code 74)',
      ],
    ]);
  });

  it('a server ended by a signal carries no twin reason, and is said with its signal, no exit code invented', async () => {
    const child = execa(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { reject: false });
    const watch = exitedDuringStart(child, 'web');
    child.kill('SIGKILL'); // through the handle (#841)
    const err = await watch.promise.catch((e: unknown) => e);
    expect(err).toMatchObject({
      service: 'web',
      exitCode: null,
      signal: 'SIGKILL',
      twinReason: null,
    });
    expect((err as Error).message).toBe(
      'web exited during the start (ended by SIGKILL, no exit code)',
    );
  });
});

// The code structure, read in the sources (no behaviour is run here): one
// translator of the twin exit codes in the CLI.
describe('architecture: one reader of the twin exit codes in the CLI', () => {
  it('the exit codes are translated in one place: no other CLI source reads the twin codes', () => {
    const readers = sources(CLI_SRC)
      .filter((p) =>
        /loopbackTwinExitReason|LOOPBACK_TWIN_EXIT_CODES/.test(readFileSync(p, 'utf8')),
      )
      .map((p) => p.slice(CLI_SRC.length + 1).replaceAll('\\', '/'));
    expect(readers).toEqual(['lib/processes.ts']);
  });
});

describe.skipIf(!V6)(
  `an exit that is not LOOPBACK_TWIN_IN_USE never becomes "address taken"${V6 ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it("with the web's [::1] really taken, only the web's own exit 73 reports the conflict", async () => {
      const held = await holdV6Only();
      try {
        const free = await quietPort('runner');
        const ports = { web: held.port, runner: free, postgres: free };
        const verdicts: Array<[string, number]> = [];
        // Unknown codes, the other two twin codes, a code of the signal range,
        // and no code at all (a signal): what `up` reads after each.
        for (const code of [null, 0, 1, 2, 70, 71, 72, 74, 75, 77, 137, 143]) {
          const late = await conflictSaidByServer(new ServiceExitedError('web', code), ports);
          verdicts.push([String(code), late.length]);
        }
        const late73 = await conflictSaidByServer(new ServiceExitedError('web', 73), ports);
        expect(verdicts.filter(([, n]) => n > 0)).toEqual([]);
        expect(late73.map((l) => [l.address, l.port])).toEqual([['[::1]', held.port]]);
        // The runner's 73 reads the runner's port only, which is free.
        await expect(
          conflictSaidByServer(new ServiceExitedError('runner', 73), ports),
        ).resolves.toEqual([]);
      } finally {
        await held.close();
      }
    });
  },
);
