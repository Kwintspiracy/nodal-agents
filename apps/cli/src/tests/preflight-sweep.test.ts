// preflight-sweep.test.ts — `up`'s first pre-flight (the sweep of every
// listener of the install's ports, lib/ports.ts) and its port plan read ONE
// table, INSTALL_PORT_ADDRESSES: a listener keeps `up` from starting only on an
// address that table says the port must be free on.
//
// The sweep used to refuse every listener that was not ours, on any address,
// before the plan ran: a program on [::1] of the database port, an address the
// database does not need, stopped the start on Windows while the plan said the
// port was fine.
//
// netstat gives the listeners and their pids on Windows only; elsewhere the
// sweep measures nothing (and the plan alone decides), which the skip says.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  findFreePort,
  installAddressesTakenBy,
  listenersOnInstallPorts,
  planInstallPorts,
  strangersOnInstallPorts,
} from '../lib/ports.ts';

describe('which listener addresses keep a port from being used @cap:installer-et-demarrer/moteur', () => {
  it('web and runner: both loopback addresses and their wildcards; the database: 127.0.0.1 and 0.0.0.0 only', () => {
    const listenerAddresses = [
      '127.0.0.1',
      '0.0.0.0',
      '[::1]',
      '[::]',
      '192.168.1.20',
      '[fe80::1]',
    ];
    const table = (['web', 'runner', 'postgres'] as const).map((service) => [
      service,
      listenerAddresses.filter((a) => installAddressesTakenBy(service, a).length > 0),
    ]);
    expect(table).toEqual([
      ['web', ['127.0.0.1', '0.0.0.0', '[::1]', '[::]']],
      ['runner', ['127.0.0.1', '0.0.0.0', '[::1]', '[::]']],
      ['postgres', ['127.0.0.1', '0.0.0.0']],
    ]);
  });

  it('a listener of ours is never a stranger, whatever its address', () => {
    const listeners = [
      { name: 'web' as const, port: 3000, pid: 10, address: '[::1]' },
      { name: 'postgres' as const, port: 25432, pid: 11, address: '127.0.0.1' },
    ];
    expect(strangersOnInstallPorts(listeners, () => true)).toEqual([]);
    expect(strangersOnInstallPorts(listeners, (l) => l.pid === 10)).toEqual([
      { port: 25432, address: '127.0.0.1', pid: 11 },
    ]);
  });
});

const V6 = await new Promise<boolean>((done) => {
  const s = createServer();
  s.once('error', () => done(false));
  s.listen({ host: '::1', port: 0, ipv6Only: true }, () => s.close(() => done(true)));
});
const WIN = process.platform === 'win32';
const RUN = V6 && WIN;

/**
 * A free port for the other services, away from the ephemeral range: a port
 * next to one the system just gave out is the next one it gives to another
 * test file running alongside.
 */
function quietPort(service: 'web' | 'runner' | 'postgres'): Promise<number> {
  return findFreePort(service, 40_000 + Math.floor(Math.random() * 8_000));
}

/** A port free on 127.0.0.1, then held by this test on [::1] only. */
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

describe.skipIf(!RUN)(
  `the sweep and the plan agree, on real sockets${RUN ? '' : ' [SKIPPED: needs Windows (netstat gives the pids) and an IPv6 loopback]'} @cap:installer-et-demarrer/moteur`,
  () => {
    it('another program on [::1] of the DATABASE port: seen by the sweep, refused by neither', async () => {
      const held = await holdV6Only();
      try {
        const web = await quietPort('web');
        const runner = await quietPort('runner');
        const ports = { web, runner, postgres: held.port };
        const listeners = await listenersOnInstallPorts(ports);
        // Measured: the sweep does see it, on [::1] of the database port.
        expect(listeners).toContainEqual({
          name: 'postgres',
          port: held.port,
          pid: process.pid,
          address: '[::1]',
        });
        expect(strangersOnInstallPorts(listeners, () => false)).toEqual([]);
        await expect(planInstallPorts(ports, new Set())).resolves.toEqual({
          foreign: [],
          moves: [],
        });
      } finally {
        await held.close();
      }
    });

    it('the same program on [::1] of the WEB port: refused by both, named the same way', async () => {
      const held = await holdV6Only();
      try {
        const runner = await quietPort('runner');
        const postgres = await quietPort('postgres');
        const ports = { web: held.port, runner, postgres };
        const named = [{ port: held.port, address: '[::1]', pid: process.pid }];
        const listeners = await listenersOnInstallPorts(ports);
        expect(strangersOnInstallPorts(listeners, () => false)).toEqual(named);
        await expect(planInstallPorts(ports, new Set())).resolves.toEqual({
          foreign: named,
          moves: [],
        });
      } finally {
        await held.close();
      }
    });
  },
);

describe('`up` refuses on the sweep with that answer and no other @cap:installer-et-demarrer/moteur', () => {
  it('up.ts source: the strangers it refuses are strangersOnInstallPorts(listenersOnInstallPorts(…))', () => {
    // Read from source: the pre-flight runs inside `runUp`, which cannot be
    // driven here without starting a stack. What the two functions answer is
    // tested above, on real sockets.
    const up = readFileSync(new URL('../commands/up.ts', import.meta.url), 'utf-8');
    const block = up.slice(
      up.indexOf('const listeners = await listenersOnInstallPorts(config.ports);'),
      up.indexOf('throw new Error(portConflictRefusal(strangers, CONFIG_FILE));'),
    );
    expect(block).toContain('const strangers = strangersOnInstallPorts(listeners, isOurs);');
    expect(block.match(/strangers\b(?!On)/g)).toEqual(['strangers', 'strangers']);
  });
});
