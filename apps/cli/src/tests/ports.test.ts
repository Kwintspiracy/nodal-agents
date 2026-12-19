// ports.test.ts — findFreePort returns a usable port

import { describe, it, expect } from 'vitest';
import {
  findFreePort,
  isPortBindable,
  DEFAULT_PORTS,
  formatPortRotation,
  listenersOnPort,
  portConflictRefusal,
  readInstallPort,
  foreignListenersOf,
  planInstallPorts,
  conflictSaidByServer,
} from '../lib/ports.ts';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import { createServer } from 'net';

/** Bind one port, resolving to false instead of throwing when the OS refuses. */
function tryListen(server: ReturnType<typeof createServer>, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    // `listen` reports refusal through the 'error' EVENT, never a throw. The
    // previous version of this helper passed only a success callback, so an
    // EACCES left the promise pending forever and the test died on a 5s
    // timeout with no indication of which port was refused.
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
}

/**
 * Occupy `count` CONSECUTIVE ports and return the base, scanning for a run the
 * OS will actually grant.
 *
 * The ports cannot be hardcoded. Windows reserves dynamic ranges for Hyper-V,
 * WSL and Docker, so binding a fixed base is a coin flip that depends on the
 * machine: 58000-58002 worked in CI and on most laptops, and failed on the
 * development machine because 58001 was reserved — a red test that said
 * nothing about the code under test.
 */
async function blockConsecutivePorts(
  count: number,
): Promise<{ base: number; servers: ReturnType<typeof createServer>[] }> {
  for (let base = 58000; base < 62000; base += count) {
    const servers: ReturnType<typeof createServer>[] = [];
    let ok = true;
    for (let i = 0; i < count; i++) {
      const s = createServer();
      if (await tryListen(s, base + i)) servers.push(s);
      else {
        ok = false;
        break;
      }
    }
    if (ok) return { base, servers };
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
  throw new Error(`No run of ${count} consecutive bindable ports found`);
}

describe('findFreePort', () => {
  it('returns a number in the valid port range', async () => {
    const port = await findFreePort('web', 40000);
    expect(port).toBeGreaterThanOrEqual(1024);
    expect(port).toBeLessThanOrEqual(65535);
  });

  it('returns a port that can actually be bound', async () => {
    const port = await findFreePort('web', 40001);
    // Verify we can actually listen on the returned port
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.listen(port, '127.0.0.1', () => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      server.on('error', reject);
    });
  });

  it('returns the preferred port if it is free', async () => {
    // Use a high port unlikely to be in use
    const preferred = 59876;
    const port = await findFreePort('web', preferred);
    // Should be preferred or higher (if preferred was taken)
    expect(port).toBeGreaterThanOrEqual(preferred);
  });

  it('skips ports that are in use', async () => {
    // Bind a port, then ask findFreePort to start from it
    const blocker = createServer();
    const blockedPort = await new Promise<number>((resolve, reject) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        if (typeof addr === 'object' && addr) {
          resolve(addr.port);
        } else {
          reject(new Error('No address'));
        }
      });
    });

    try {
      const port = await findFreePort('web', blockedPort);
      // Should have skipped the blocked port
      expect(port).not.toBe(blockedPort);
      expect(port).toBeGreaterThan(blockedPort);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it('rejects after maxAttempts', async () => {
    const maxAttempts = 3;
    const { base, servers } = await blockConsecutivePorts(maxAttempts);

    try {
      await expect(findFreePort('web', base, maxAttempts)).rejects.toThrow(
        'Could not find a free port',
      );
    } finally {
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    }
  });
});

describe('isPortBindable', () => {
  it('returns true for a port that nothing is holding', async () => {
    const port = await findFreePort('web', 60100);
    await expect(isPortBindable('web', port)).resolves.toBe(true);
  });

  it('returns false when the port is already in use', async () => {
    const blocker = createServer();
    const blockedPort = await new Promise<number>((resolve, reject) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        if (typeof addr === 'object' && addr) resolve(addr.port);
        else reject(new Error('No address'));
      });
    });

    try {
      await expect(isPortBindable('web', blockedPort)).resolves.toBe(false);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it('returns false for an out-of-range port (negative)', async () => {
    // Out-of-range integers raise on listen(); the helper resolves to false.
    await expect(isPortBindable('web', -1)).resolves.toBe(false);
  });

  it('does not throw — always resolves boolean', async () => {
    // Whatever the kernel says, the helper must not reject.
    const result = await isPortBindable('web', 0).catch(() => 'rejected');
    expect(typeof result).toBe('boolean');
  });
});

// A port is free only when it is free on BOTH loopback addresses: Nodal holds
// the two (packages/shared/src/loopback-twin.ts), so a port whose ::1 another
// program holds is not one `up` may rotate onto, nor start on.
// Measured by the product's own probe: skipped only where nobody can listen
// on ::1, with the system's answer in the title.
const V6_ABSENT = await ipv6LoopbackNotice();
const V6 = V6_ABSENT === null;

describe.skipIf(!V6)(
  `a port held on ::1 only is not free${V6 ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    /**
     * A free port for the other services, away from the ephemeral range: a
     * port next to one the system just gave out is the next one it gives to
     * another test file running alongside.
     */
    function quietPort(service: 'web' | 'runner' | 'postgres'): Promise<number> {
      return findFreePort(service, 40_000 + Math.floor(Math.random() * 8_000));
    }

    async function holdV6Only(): Promise<{ port: number; close: () => Promise<void> }> {
      // A port free on 127.0.0.1 AND ::1, then taken on ::1 only.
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

    it('isPortBindable is false when another program listens on [::1] only', async () => {
      const held = await holdV6Only();
      try {
        await expect(isPortBindable('web', held.port)).resolves.toBe(false);
      } finally {
        await held.close();
      }
    });

    it('findFreePort skips a port held on [::1] only', async () => {
      const held = await holdV6Only();
      try {
        const port = await findFreePort('web', held.port);
        expect(port).toBeGreaterThan(held.port);
      } finally {
        await held.close();
      }
    });

    it('the database port has no twin: [::1] taken does not keep it from starting, nor move it', async () => {
      const held = await holdV6Only();
      try {
        await expect(isPortBindable('postgres', held.port)).resolves.toBe(true);
        await expect(findFreePort('postgres', held.port)).resolves.toBe(held.port);
        const reading = await readInstallPort('postgres', held.port);
        expect(reading.addresses.map((a) => [a.address, a.state.state])).toEqual([
          ['127.0.0.1', 'free'],
        ]);
      } finally {
        await held.close();
      }
    });

    it('planInstallPorts: [::1] taken on the web port is refused, the same port as the database is kept, nothing moves', async () => {
      const held = await holdV6Only();
      try {
        const free = await quietPort('runner');
        const plan = await planInstallPorts(
          { web: held.port, runner: free, postgres: held.port },
          new Set(),
        );
        const pid = process.platform === 'win32' ? process.pid : null;
        expect(plan).toEqual({
          foreign: [{ port: held.port, address: '[::1]', pid }],
          moves: [],
          // On the database port, the same socket is on an address it does
          // not require: seen, and said by `up`, not refused.
          seen: [{ name: 'postgres', port: held.port, address: '[::1]', pid }],
        });
      } finally {
        await held.close();
      }
    });

    it('planInstallPorts: a port our own killed orphan still holds (a ghost) is moved, not refused', async () => {
      const held = await holdV6Only();
      try {
        const free = await quietPort('runner');
        const plan = await planInstallPorts(
          { web: free, runner: held.port, postgres: free },
          new Set([held.port]),
        );
        expect(plan.foreign).toEqual([]);
        expect(plan.moves.map((m) => [m.name, m.from])).toEqual([['runner', held.port]]);
        expect(plan.moves[0]?.to).toBeGreaterThan(held.port);
      } finally {
        await held.close();
      }
    });

    it('after a start a server ended: a conflict only when that server said so, and only on its own port', async () => {
      const held = await holdV6Only();
      try {
        const free = await quietPort('runner');
        const ports = { web: held.port, runner: free, postgres: free };
        const named = [
          {
            port: held.port,
            address: '[::1]',
            pid: process.platform === 'win32' ? process.pid : null,
          },
        ];
        // The web said its twin's address was taken: whoever holds it is named.
        await expect(
          conflictSaidByServer({ service: 'web', twinReason: 'LOOPBACK_TWIN_IN_USE' }, ports),
        ).resolves.toEqual(named);
        // A crash, a lost twin: reported as themselves, whatever holds a port.
        await expect(
          conflictSaidByServer({ service: 'web', twinReason: null }, ports),
        ).resolves.toEqual([]);
        await expect(
          conflictSaidByServer({ service: 'web', twinReason: 'LOOPBACK_TWIN_LOST' }, ports),
        ).resolves.toEqual([]);
        // The runner said so of ITS port, which is free: the web's is not read.
        await expect(
          conflictSaidByServer({ service: 'runner', twinReason: 'LOOPBACK_TWIN_IN_USE' }, ports),
        ).resolves.toEqual([]);
      } finally {
        await held.close();
      }
    });

    it('the holder of [::1] is named the same way on every system: address, port, and the pid where the system gives one', async () => {
      const held = await holdV6Only();
      try {
        const reading = await readInstallPort('runner', held.port);
        expect(reading.bindable).toBe(false);
        expect(reading.addresses.map((a) => [a.address, a.state.state])).toEqual([
          ['127.0.0.1', 'free'],
          ['::1', 'in_use'],
        ]);
        // netstat is read on Windows only: elsewhere the pid is not invented.
        expect(await foreignListenersOf(reading)).toEqual([
          {
            port: held.port,
            address: '[::1]',
            pid: process.platform === 'win32' ? process.pid : null,
          },
        ]);
      } finally {
        await held.close();
      }
    });
  },
);

// The pre-flight of `up` judges every listener of a port, with its address:
// ours on 127.0.0.1 does not hide somebody else on ::1. Read through netstat's
// Windows output; elsewhere the list is empty, which every caller reads as
// "no measurement", never as "nothing is there". Both are asserted.
const onWindows = process.platform === 'win32';
describe.skipIf(!V6)(
  `every listener of a port, with its address${V6 ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it('a port held on 127.0.0.1 and on ::1 shows both, each with its pid, where netstat is read; nothing invented elsewhere', async () => {
      const v4 = createServer();
      const port = await new Promise<number>((r) =>
        v4.listen(0, '127.0.0.1', () => r((v4.address() as { port: number }).port)),
      );
      const v6 = createServer();
      await new Promise<void>((r) => v6.listen({ host: '::1', port, ipv6Only: true }, () => r()));
      try {
        const found = await listenersOnPort(port);
        if (onWindows) {
          expect(found).toEqual(
            expect.arrayContaining([
              { address: '127.0.0.1', pid: process.pid },
              { address: '[::1]', pid: process.pid },
            ]),
          );
        } else {
          expect(found).toEqual([]);
        }
      } finally {
        await new Promise<void>((r) => v6.close(() => r()));
        await new Promise<void>((r) => v4.close(() => r()));
      }
    });
  },
);

describe('the refusal for a port somebody else holds @cap:installer-et-demarrer/moteur', () => {
  it('one text for both loopback addresses: each address, its port and its pid', () => {
    const text = portConflictRefusal(
      [
        { port: 3000, address: '127.0.0.1', pid: 11 },
        { port: 3000, address: '[::1]', pid: 22 },
      ],
      'CONFIG',
    );
    expect(text).toBe(
      'Port conflict with a process that is not ours:\n' +
        '  - 127.0.0.1:3000 is held by pid 11, which Nodal-Agents did not start\n' +
        '  - [::1]:3000 is held by pid 22, which Nodal-Agents did not start\n\n' +
        '  Nodal-Agents will not kill a process it did not start — it could be your own\n' +
        '  work. Stop it yourself, or change the port in CONFIG.',
    );
  });

  it('the same text where the system gives no pid: the address and the reason, no pid invented', () => {
    expect(portConflictRefusal([{ port: 3001, address: '[::1]', pid: null }], 'CONFIG')).toBe(
      'Port conflict with a process that is not ours:\n' +
        '  - [::1]:3001 is held by a program Nodal-Agents did not start (this system does not say which pid)\n\n' +
        '  Nodal-Agents will not kill a process it did not start — it could be your own\n' +
        '  work. Stop it yourself, or change the port in CONFIG.',
    );
  });
});

describe('DEFAULT_PORTS', () => {
  it('has the expected default values', () => {
    expect(DEFAULT_PORTS.web).toBe(3000);
    expect(DEFAULT_PORTS.runner).toBe(3001);
    expect(DEFAULT_PORTS.postgres).toBe(25432);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('formatPortRotation @cap:installer-et-demarrer/moteur', () => {
  // Review pass 3 of #114. After a hard Ctrl+C on a machine whose process table
  // will not answer, a recorded child can still hold :3000. Every path refuses
  // it — nothing is killed on an unconfirmed identity — and `up` rotates around
  // it. The stack comes back on :3001 and that worker is still there, holding
  // the old port, and nobody was ever told.
  it('names the pid left running and says the port was abandoned, not freed', () => {
    const lines = formatPortRotation([{ name: 'web', from: 3000, to: 3001, heldBy: 4242 }]);
    const text = lines.join(' ');
    expect(text).toContain('web: 3000 → 3001');
    expect(text).toContain('pid 4242');
    expect(text).toContain('abandoned, not freed');
    expect(text).toMatch(/was not stopped/);
  });

  it('says nothing about a holder when no pid was measured', () => {
    // A Windows reservation, or a ghost socket bound to a dead pid: the port is
    // unbindable and there is nobody to name. Inventing one here is the mistake
    // #97 made thirteen times in one incident report.
    const lines = formatPortRotation([{ name: 'postgres', from: 25432, to: 25433, heldBy: null }]);
    expect(lines).toEqual(['  - postgres: 25432 → 25433']);
  });

  it('reports each rotated port on its own', () => {
    const lines = formatPortRotation([
      { name: 'web', from: 3000, to: 3001, heldBy: 11 },
      { name: 'runner', from: 3001, to: 3002, heldBy: null },
    ]);
    expect(lines.filter((l) => l.includes('→'))).toHaveLength(2);
    expect(lines.filter((l) => l.includes('STILL HELD'))).toHaveLength(1);
  });
});

describe('planInstallPorts: one decision over the three ports @cap:installer-et-demarrer/moteur', () => {
  /** Three consecutive bindable ports; the first `held` stay held by this process. */
  async function consecutive(held: number): Promise<{ base: number; close: () => Promise<void> }> {
    const { base, servers } = await blockConsecutivePorts(3);
    const close = (list: ReturnType<typeof createServer>[]) =>
      Promise.all(list.map((s) => new Promise<void>((r) => s.close(() => r()))));
    await close(servers.slice(held));
    return { base, close: () => close(servers.slice(0, held)).then(() => undefined) };
  }

  it('a web port that must move is moved past the runner and Postgres ports, though neither is listening yet', async () => {
    const { base, close } = await consecutive(1);
    try {
      // Held by our own killed orphan (a ghost): moved, not refused.
      const plan = await planInstallPorts(
        { web: base, runner: base + 1, postgres: base + 2 },
        new Set([base]),
      );
      expect(plan.foreign).toEqual([]);
      expect(plan.moves.map((m) => [m.name, m.from])).toEqual([['web', base]]);
      expect(plan.moves[0]!.to).toBeGreaterThan(base + 2);
    } finally {
      await close();
    }
  });

  it('two ports that must move land on two different ports, neither one of the configuration', async () => {
    const { base, close } = await consecutive(2);
    try {
      const plan = await planInstallPorts(
        { web: base, runner: base + 1, postgres: base + 2 },
        new Set([base, base + 1]),
      );
      expect(plan.moves.map((m) => [m.name, m.from])).toEqual([
        ['web', base],
        ['runner', base + 1],
      ]);
      const to = plan.moves.map((m) => m.to);
      expect(new Set(to).size).toBe(2);
      for (const port of to) expect([base, base + 1, base + 2]).not.toContain(port);
    } finally {
      await close();
    }
  });

  it('findFreePort never answers a reserved port, free or not', async () => {
    const base = await findFreePort('runner', 43200);
    const port = await findFreePort('runner', base, 20, new Set([base, base + 1]));
    expect(port).toBeGreaterThanOrEqual(base + 2);
  });
});
