// preflight-sweep.test.ts — `up`'s first pre-flight (the sweep of every
// listener of the install's ports, lib/ports.ts) and its port plan read ONE
// table, INSTALL_PORT_ADDRESSES: a listener keeps `up` from starting only on an
// address that table says the port must be free on. Every other listener that
// is not ours is SAID (`answerStrangers`): none is passed over in silence.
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
  answerStrangers,
  findFreePort,
  installAddressesTakenBy,
  listenersOnInstallPorts,
  planInstallPorts,
  portConflictRefusal,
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
      { name: 'postgres' as const, port: 25432, pid: 12, address: '[::1]' },
    ];
    expect(strangersOnInstallPorts(listeners, () => true)).toEqual({ refused: [], seen: [] });
    expect(strangersOnInstallPorts(listeners, (l) => l.pid === 10)).toEqual({
      refused: [{ port: 25432, address: '127.0.0.1', pid: 11 }],
      seen: [{ name: 'postgres', port: 25432, pid: 12, address: '[::1]' }],
    });
  });

  it('every stranger is refused or said: one line per program, named as the refusal names it, said before the refusal', () => {
    const said: string[] = [];
    const strangers = strangersOnInstallPorts(
      [
        { name: 'web', port: 3000, pid: 7, address: '[::1]' },
        { name: 'postgres', port: 25432, pid: 8, address: '[::1]' },
        { name: 'web', port: 3000, pid: 8, address: '192.168.1.20' },
        { name: 'runner', port: 3001, pid: 9, address: '[fe80::1]' },
      ],
      () => false,
    );
    expect(() => answerStrangers(strangers, 'CONFIG', (t) => said.push(t))).toThrow(
      new Error(portConflictRefusal([{ port: 3000, address: '[::1]', pid: 7 }], 'CONFIG')),
    );
    expect(said).toEqual([
      "On this install's ports, programs Nodal-Agents did not start, on addresses it does not need:\n" +
        '  - [::1]:25432, 192.168.1.20:3000 are held by pid 8, which Nodal-Agents did not start\n' +
        '  - [fe80::1]:3001 is held by pid 9, which Nodal-Agents did not start\n\n' +
        '  Nodal-Agents connects to these ports on 127.0.0.1 only and never reaches them.\n' +
        '  A tool that reaches one of these ports by the address above, or by a name such\n' +
        '  as localhost that can lead there, may reach that program instead. Point such a\n' +
        '  tool at 127.0.0.1, or stop that program.',
    ]);
    // The refusal names a program in the same words.
    expect(portConflictRefusal([{ port: 3000, address: '[::1]', pid: 7 }], 'CONFIG')).toContain(
      '  - [::1]:3000 is held by pid 7, which Nodal-Agents did not start\n',
    );
  });

  it('nothing seen, or only ours: nothing said, nothing refused', () => {
    const said: string[] = [];
    answerStrangers({ refused: [], seen: [] }, 'CONFIG', (t) => said.push(t));
    answerStrangers(
      strangersOnInstallPorts(
        [{ name: 'postgres', port: 25432, pid: 8, address: '[::1]' }],
        () => true,
      ),
      'CONFIG',
      (t) => said.push(t),
    );
    expect(said).toEqual([]);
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
    it('another program on [::1] of the DATABASE port: seen by the sweep, refused by neither, SAID', async () => {
      const held = await holdV6Only();
      try {
        const web = await quietPort('web');
        const runner = await quietPort('runner');
        const ports = { web, runner, postgres: held.port };
        const listeners = await listenersOnInstallPorts(ports);
        // Measured: the sweep does see it, on [::1] of the database port.
        const seen = { name: 'postgres', port: held.port, pid: process.pid, address: '[::1]' };
        expect(listeners).toContainEqual(seen);
        const strangers = strangersOnInstallPorts(listeners, () => false);
        expect(strangers).toEqual({ refused: [], seen: [seen] });
        await expect(planInstallPorts(ports, new Set())).resolves.toEqual({
          foreign: [],
          moves: [],
        });
        const said: string[] = [];
        answerStrangers(strangers, 'CONFIG', (t) => said.push(t));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(
          `\n  - [::1]:${held.port} is held by pid ${process.pid}, which Nodal-Agents did not start\n`,
        );
        expect(said[0]).toContain('Point such a\n  tool at 127.0.0.1, or stop that program.');
      } finally {
        await held.close();
      }
    });

    it('the same socket held by our own database: nothing said, nothing refused', async () => {
      const held = await holdV6Only();
      try {
        const web = await quietPort('web');
        const runner = await quietPort('runner');
        const listeners = await listenersOnInstallPorts({ web, runner, postgres: held.port });
        expect(listeners.map((l) => [l.name, l.address])).toContainEqual(['postgres', '[::1]']);
        const said: string[] = [];
        // `up`'s isOurs for the database: its postmaster, by data dir. Here,
        // the pid holding the socket.
        answerStrangers(
          strangersOnInstallPorts(listeners, (l) => l.pid === process.pid),
          'CONFIG',
          (t) => said.push(t),
        );
        expect(said).toEqual([]);
      } finally {
        await held.close();
      }
    });

    it('nothing listening on the ports: nothing seen, nothing said', async () => {
      const ports = {
        web: await quietPort('web'),
        runner: await quietPort('runner'),
        postgres: await quietPort('postgres'),
      };
      const listeners = await listenersOnInstallPorts(ports);
      expect(listeners).toEqual([]);
      const said: string[] = [];
      answerStrangers(
        strangersOnInstallPorts(listeners, () => false),
        'CONFIG',
        (t) => said.push(t),
      );
      expect(said).toEqual([]);
    });

    it('the same program on [::1] of the WEB port: refused by both, named the same way, not in the notice', async () => {
      const held = await holdV6Only();
      try {
        const runner = await quietPort('runner');
        const postgres = await quietPort('postgres');
        const ports = { web: held.port, runner, postgres };
        const named = [{ port: held.port, address: '[::1]', pid: process.pid }];
        const listeners = await listenersOnInstallPorts(ports);
        const strangers = strangersOnInstallPorts(listeners, () => false);
        expect(strangers).toEqual({ refused: named, seen: [] });
        await expect(planInstallPorts(ports, new Set())).resolves.toEqual({
          foreign: named,
          moves: [],
        });
        const said: string[] = [];
        expect(() => answerStrangers(strangers, 'CONFIG', (t) => said.push(t))).toThrow(
          new Error(portConflictRefusal(named, 'CONFIG')),
        );
        expect(said).toEqual([]);
      } finally {
        await held.close();
      }
    });
  },
);

describe('`up` refuses and says on the sweep with that answer and no other @cap:installer-et-demarrer/moteur', () => {
  it('up.ts source: answerStrangers(strangersOnInstallPorts(listenersOnInstallPorts(…))), said on the console', () => {
    // Read from source: the pre-flight runs inside `runUp`, which cannot be
    // driven here without starting a stack. What the functions answer is
    // tested above, on real sockets.
    const up = readFileSync(new URL('../commands/up.ts', import.meta.url), 'utf-8');
    const start = up.indexOf('const listeners = await listenersOnInstallPorts(config.ports);');
    const call = up.indexOf(
      'answerStrangers(strangersOnInstallPorts(listeners, isOurs), CONFIG_FILE, (text) =>',
    );
    expect(start).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(start);
    expect(up.slice(call, call + 200)).toMatch(
      /^answerStrangers\(strangersOnInstallPorts\(listeners, isOurs\), CONFIG_FILE, \(text\) =>\s+console\.log\(chalk\.yellow\(text\)\),\s+\);/,
    );
    // The only reading of the sweep's strangers.
    expect(up.match(/strangersOnInstallPorts\(/g)).toHaveLength(1);
  });
});
