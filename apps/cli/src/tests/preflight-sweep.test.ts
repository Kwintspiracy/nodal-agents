// preflight-sweep.test.ts — `up`'s first pre-flight (the sweep of every
// listener of the install's ports, lib/ports.ts) and its port plan read ONE
// table, INSTALL_PORT_ADDRESSES: a listener keeps `up` from starting only on an
// address that table says the port must be free on. Every other program on the
// install's ports is SEEN by the plan and SAID by `up` (`answerStrangers`),
// on every system: none is passed over in silence.
//
// Two sources, one list (`strangersSeenOn`): netstat where it exists (Windows,
// with the pid), and a bind of each loopback address the table does not
// require (every system; no pid where the system gives none).
//
// The sweep used to refuse every listener that was not ours, on any address,
// before the plan ran: a program on [::1] of the database port, an address the
// database does not need, stopped the start on Windows while the plan said the
// port was fine.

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
  strangersSeenOn,
  unrequiredLoopbackAddresses,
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

  it('the sweep refuses a stranger on a required address only, and never one of ours', () => {
    const listeners = [
      { name: 'web' as const, port: 3000, pid: 10, address: '[::1]' },
      { name: 'postgres' as const, port: 25432, pid: 11, address: '127.0.0.1' },
      { name: 'postgres' as const, port: 25432, pid: 12, address: '[::1]' },
      { name: 'web' as const, port: 3000, pid: 13, address: '192.168.1.20' },
    ];
    expect(strangersOnInstallPorts(listeners, () => true)).toEqual([]);
    expect(strangersOnInstallPorts(listeners, (l) => l.pid === 10)).toEqual([
      { port: 25432, address: '127.0.0.1', pid: 11 },
    ]);
  });

  it('the loopback addresses the table does not require, the ones the plan binds to look: ::1 of the database port', () => {
    expect(
      (['web', 'runner', 'postgres'] as const).map((s) => [s, unrequiredLoopbackAddresses(s)]),
    ).toEqual([
      ['web', []],
      ['runner', []],
      ['postgres', ['::1']],
    ]);
  });
});

describe('what the plan sees, from its two sources, as one list @cap:installer-et-demarrer/moteur', () => {
  const free = { state: 'free' } as const;
  const inUse = { state: 'in_use' } as const;

  it('netstat: a listener on an address the table does not require, with its pid; a required one is not seen', () => {
    expect(
      strangersSeenOn(
        'web',
        3000,
        [
          { address: '[::1]', pid: 7 },
          { address: '192.168.1.20', pid: 8 },
        ],
        [],
      ),
    ).toEqual([{ name: 'web', port: 3000, address: '192.168.1.20', pid: 8 }]);
  });

  it('the bind: an unrequired address in use is seen, without a pid where nothing names one', () => {
    expect(strangersSeenOn('postgres', 25432, [], [{ address: '::1', state: inUse }])).toEqual([
      { name: 'postgres', port: 25432, address: '[::1]', pid: null },
    ]);
  });

  it('both sources on one address: one entry, the one with the pid', () => {
    expect(
      strangersSeenOn(
        'postgres',
        25432,
        [{ address: '[::1]', pid: 9 }],
        [{ address: '::1', state: inUse }],
      ),
    ).toEqual([{ name: 'postgres', port: 25432, address: '[::1]', pid: 9 }]);
    // A wildcard of the family already names the program: not twice.
    expect(
      strangersSeenOn(
        'postgres',
        25432,
        [{ address: '[::]', pid: 9 }],
        [{ address: '::1', state: inUse }],
      ),
    ).toEqual([{ name: 'postgres', port: 25432, address: '[::]', pid: 9 }]);
  });

  it('free, absent (no IPv6 loopback) or refused for another reason: nobody is there, nothing seen', () => {
    for (const state of [
      free,
      { state: 'absent', code: 'EADDRNOTAVAIL' } as const,
      { state: 'absent', code: 'EAFNOSUPPORT' } as const,
      { state: 'unavailable', code: 'EACCES' } as const,
    ]) {
      expect(strangersSeenOn('postgres', 25432, [], [{ address: '::1', state }])).toEqual([]);
    }
  });
});

describe('what `up` says of them @cap:installer-et-demarrer/moteur', () => {
  it('one line per program, named as the refusal names it, said before the refusal', () => {
    const said: string[] = [];
    const refused = [{ port: 3000, address: '[::1]', pid: 7 }];
    expect(() =>
      answerStrangers(
        {
          refused,
          seen: [
            { name: 'postgres', port: 25432, address: '[::1]', pid: 8 },
            { name: 'web', port: 3000, address: '192.168.1.20', pid: 8 },
            { name: 'runner', port: 3001, address: '[fe80::1]', pid: null },
            { name: 'postgres', port: 25432, address: '[::]', pid: null },
          ],
        },
        'CONFIG',
        (t) => said.push(t),
      ),
    ).toThrow(new Error(portConflictRefusal(refused, 'CONFIG')));
    expect(said).toEqual([
      "On this install's ports, programs Nodal-Agents did not start, on addresses it does not need:\n" +
        '  - [::1]:25432, 192.168.1.20:3000 are held by pid 8, which Nodal-Agents did not start\n' +
        '  - [fe80::1]:3001 is held by a program Nodal-Agents did not start (this system does not say which pid)\n' +
        '  - [::]:25432 is held by a program Nodal-Agents did not start (this system does not say which pid)\n\n' +
        '  Nodal-Agents connects to these ports on 127.0.0.1 only and never reaches them.\n' +
        '  A tool that reaches one of these ports by the address above, or by a name such\n' +
        '  as localhost that can lead there, may reach that program instead. Point such a\n' +
        '  tool at 127.0.0.1, or stop that program.',
    ]);
    // The refusal names a program in the same words.
    expect(portConflictRefusal(refused, 'CONFIG')).toContain(
      '  - [::1]:3000 is held by pid 7, which Nodal-Agents did not start\n',
    );
  });

  it('nothing seen: nothing said, nothing refused', () => {
    const said: string[] = [];
    answerStrangers({ refused: [], seen: [] }, 'CONFIG', (t) => said.push(t));
    expect(said).toEqual([]);
  });
});

const V6 = await new Promise<boolean>((done) => {
  const s = createServer();
  s.once('error', () => done(false));
  s.listen({ host: '::1', port: 0, ipv6Only: true }, () => s.close(() => done(true)));
});
const WIN = process.platform === 'win32';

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

/** The pid the system names for a socket of this process: netstat on Windows, none elsewhere. */
const OUR_PID = WIN ? process.pid : null;

describe.skipIf(!V6)(
  `the plan, on real sockets, on every system${V6 ? '' : ' [SKIPPED: needs an IPv6 loopback]'} @cap:installer-et-demarrer/moteur`,
  () => {
    it('another program on [::1] of the DATABASE port: seen by the plan and said, refused by neither', async () => {
      const held = await holdV6Only();
      try {
        const ports = {
          web: await quietPort('web'),
          runner: await quietPort('runner'),
          postgres: held.port,
        };
        const plan = await planInstallPorts(ports, new Set());
        const seen = [{ name: 'postgres', port: held.port, address: '[::1]', pid: OUR_PID }];
        expect(plan).toEqual({ foreign: [], moves: [], seen });
        if (WIN) {
          // The sweep sees it too, and does not refuse it.
          const listeners = await listenersOnInstallPorts(ports);
          expect(listeners).toContainEqual({ ...seen[0], pid: process.pid });
          expect(strangersOnInstallPorts(listeners, () => false)).toEqual([]);
        }
        const said: string[] = [];
        answerStrangers({ refused: plan.foreign, seen: plan.seen }, 'CONFIG', (t) => said.push(t));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(
          OUR_PID === null
            ? `\n  - [::1]:${held.port} is held by a program Nodal-Agents did not start (this system does not say which pid)\n`
            : `\n  - [::1]:${held.port} is held by pid ${OUR_PID}, which Nodal-Agents did not start\n`,
        );
        expect(said[0]).toContain('Point such a\n  tool at 127.0.0.1, or stop that program.');
      } finally {
        await held.close();
      }
    });

    it('nothing on the ports: nothing seen, nothing said', async () => {
      const plan = await planInstallPorts(
        {
          web: await quietPort('web'),
          runner: await quietPort('runner'),
          postgres: await quietPort('postgres'),
        },
        new Set(),
      );
      expect(plan).toEqual({ foreign: [], moves: [], seen: [] });
      const said: string[] = [];
      answerStrangers({ refused: plan.foreign, seen: plan.seen }, 'CONFIG', (t) => said.push(t));
      expect(said).toEqual([]);
    });

    it('[::1] of the database port held by a ghost of our own orphans: not seen', async () => {
      const held = await holdV6Only();
      try {
        const plan = await planInstallPorts(
          { web: await quietPort('web'), runner: await quietPort('runner'), postgres: held.port },
          new Set([held.port]),
        );
        expect(plan).toEqual({ foreign: [], moves: [], seen: [] });
      } finally {
        await held.close();
      }
    });

    it('the same program on [::1] of the WEB port: refused by the plan (and the sweep), not in what is seen', async () => {
      const held = await holdV6Only();
      try {
        const ports = {
          web: held.port,
          runner: await quietPort('runner'),
          postgres: await quietPort('postgres'),
        };
        const named = [{ port: held.port, address: '[::1]', pid: OUR_PID }];
        const plan = await planInstallPorts(ports, new Set());
        expect(plan).toEqual({ foreign: named, moves: [], seen: [] });
        if (WIN) {
          const listeners = await listenersOnInstallPorts(ports);
          expect(strangersOnInstallPorts(listeners, () => false)).toEqual(named);
        }
        const said: string[] = [];
        expect(() =>
          answerStrangers({ refused: plan.foreign, seen: plan.seen }, 'CONFIG', (t) =>
            said.push(t),
          ),
        ).toThrow(new Error(portConflictRefusal(named, 'CONFIG')));
        expect(said).toEqual([]);
      } finally {
        await held.close();
      }
    });
  },
);

describe('`up` reads, says and refuses with those answers and no other @cap:installer-et-demarrer/moteur', () => {
  // Read from source: the pre-flight runs inside `runUp`, which cannot be
  // driven here without starting a stack. What the functions answer is tested
  // above, on real sockets.
  const up = readFileSync(new URL('../commands/up.ts', import.meta.url), 'utf-8');

  it('the sweep refuses strangersOnInstallPorts(listenersOnInstallPorts(…)) and nothing else', () => {
    const start = up.indexOf('const listeners = await listenersOnInstallPorts(config.ports);');
    const block = up.slice(
      start,
      up.indexOf('throw new Error(portConflictRefusal(strangers, CONFIG_FILE));'),
    );
    expect(start).toBeGreaterThan(-1);
    expect(block).toContain('const strangers = strangersOnInstallPorts(listeners, isOurs);');
    expect(block.match(/strangers\b(?!On)/g)).toEqual(['strangers', 'strangers']);
  });

  it('what the plan sees is said on the console, before its refusal, by the one call', () => {
    const call = up.indexOf('answerStrangers({ refused: foreign, seen }, CONFIG_FILE, (text) =>');
    expect(call).toBeGreaterThan(-1);
    expect(up.slice(call, call + 200)).toMatch(
      /^answerStrangers\(\{ refused: foreign, seen \}, CONFIG_FILE, \(text\) =>\s+console\.log\(chalk\.yellow\(text\)\),\s+\);/,
    );
    expect(up.match(/answerStrangers\(/g)).toHaveLength(1);
    expect(up.slice(up.indexOf('= await planInstallPorts(config.ports, ghostPorts);'), call)).toBe(
      '= await planInstallPorts(config.ports, ghostPorts);\n  ',
    );
  });

  it('the plan reads the ports after the already-running check and the orphans, before our database starts: nothing of ours listens there', () => {
    const plan = up.indexOf('await planInstallPorts(config.ports, ghostPorts)');
    const alreadyRunning = up.indexOf('throw new AlreadyRunningError(startVerdict.message);');
    const orphansDone = up.indexOf("console.log(chalk.green('Orphans cleaned up.\\n'));");
    const database = up.indexOf('// ── 2. Start embedded Postgres');
    expect([alreadyRunning, orphansDone, plan, database].every((i) => i > -1)).toBe(true);
    expect(alreadyRunning).toBeLessThan(orphansDone);
    expect(orphansDone).toBeLessThan(plan);
    expect(plan).toBeLessThan(database);
  });
});
