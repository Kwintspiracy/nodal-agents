// db-clients-served-address.pg.test.ts — every client the CLI opens on the
// install's database connects to the address it is served on, 127.0.0.1,
// never to the other loopback address of its port.
//
// Proven by behaviour, not by reading the code (the architecture scanner,
// `scanForOwnServerByName`, reads text only): a REAL cluster is started by the
// CLI's own function, `startEmbeddedPostgres`, with every client it opens on
// the way (the start probe, the database creation, pgvector, the role
// password sessions of `ensureRolePassword`, here with a role to move from the
// shipped password), while a listener of this test holds [::1] of the
// database port from BEFORE the first start. What is asserted is the real
// result: that listener accepted no connection, and the start succeeded with
// the role moved.
//
// `localhost` is made to resolve to ::1 first in this process for the time
// of the case (`dns.setDefaultResultOrder('ipv6first')`, put back after), the
// order Windows gives it: a
// client that used the name, not the address, would reach the listener. The
// test checks that this holds before it starts, and fails if it does not: it
// would then prove nothing.
//
// Skipped on a MEASURED answer, never on a system's name, with the answer in
// the title: a machine that does not start a real cluster (asked by starting
// one, `embedded-postgres-available.ts`; where the CI requires a real
// cluster, NODAL_REAL_POSTGRES=1 on Linux and on Windows, a failed start
// is an error at load, never a skip), or that has
// no IPv6 loopback (asked by listening on ::1, `ipv6LoopbackNotice`, the
// product's own measure). The probe's cluster is not this case's: the case
// needs [::1] held BEFORE its first start, on its own folder, so the probe's
// cluster is stopped at load and only its answer is kept.

import { afterAll, describe, expect, it } from 'vitest';
import dns from 'node:dns';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  pickFreePort,
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
} from '@nodal-agents/test-kit';
import { createClient } from '@nodal-agents/db';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import {
  LEGACY_PG_PASSWORD,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
} from '../lib/postgres.ts';
import { embeddedPostgres } from './embedded-postgres-available.ts';
import { stopTestCluster } from './cluster-probe.ts';

// Every stop of a cluster here goes through stopRealCluster (#1330), by
// stopTestCluster: asked again while the system does not answer, within
// Q = STOP_QUESTIONS_BUDGET_MS (30 s, pinned in cluster-probe.test.ts). Each
// timeout is what it had, plus Q per stop, written as a number.

// The probe's cluster answered the question; this case starts its own. It is
// stopped before this file opens anything of its own; a stop that fails ends
// the file here, saying where a postmaster may still run (the probe's folder
// is then kept: something may still be using it).
try {
  if (embeddedPostgres.handle) await stopTestCluster(embeddedPostgres.handle);
} catch (err) {
  throw new Error(
    `the probe's cluster could not be stopped (${err instanceof Error ? err.message : String(err)}): ` +
      `a postmaster may still be running against ${embeddedPostgres.root}`,
  );
}

const root = mkdtempSync(join(tmpdir(), 'nodal-pg-served-'));
const pgCtl = await resolvePgCtl();
const PASSWORD = 'nodal-served-address-test-password';

/** The order `localhost` resolves in, before the case changes it. */
const ORDER_AT_LOAD = dns.getDefaultResultOrder();
/** Every port whose [::1] the case held. */
const portsHeld: number[] = [];

/** The ports of `ports` whose [::1] something still listens on. */
async function stillHeldOnV6(ports: readonly number[]): Promise<number[]> {
  const held: number[] = [];
  for (const port of ports) {
    const free = await new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once('error', () => done(false));
      probe.listen({ host: '::1', port, ipv6Only: true }, () => probe.close(() => done(true)));
    });
    if (!free) held.push(port);
  }
  return held;
}

afterAll(async () => {
  try {
    // What the case changed or opened is put back or closed, whatever path
    // it left by.
    expect({
      order: dns.getDefaultResultOrder(),
      stillHeld: await stillHeldOnV6(portsHeld),
    }).toEqual({ order: ORDER_AT_LOAD, stillHeld: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(embeddedPostgres.root, { recursive: true, force: true });
  }
});

/** Why this machine cannot run the case, as measured here; empty when it can. */
const SKIP_REASON = await (async (): Promise<string> => {
  if (!embeddedPostgres.available) {
    return ` [SKIPPED: this machine did not start a real cluster: ${embeddedPostgres.reason}]`;
  }
  const v6 = await ipv6LoopbackNotice();
  return v6 === null ? '' : ` [SKIPPED: ${v6}]`;
})();

/**
 * A port free on both loopback addresses, then held on [::1] only by a
 * listener that records every connection it accepts and closes it.
 */
async function holdV6OfAFreePort(): Promise<{
  port: number;
  accepted: string[];
  close: () => Promise<void>;
}> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await pickFreePort();
    const accepted: string[] = [];
    const server: Server = createServer((socket) => {
      accepted.push(`${socket.remoteAddress}:${socket.remotePort}`);
      socket.destroy();
    });
    const held = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen({ host: '::1', port, ipv6Only: true }, () => resolve(true));
    });
    if (held) {
      portsHeld.push(port);
      return {
        port,
        accepted,
        close: () => new Promise<void>((r) => server.close(() => r())),
      };
    }
  }
  // This machine was measured to have an IPv6 loopback (SKIP_REASON): twenty
  // ports that all refuse [::1] is something else, and it is said.
  throw new Error(
    'no port whose [::1] this test could hold, after 20 draws, on a machine with an IPv6 loopback',
  );
}

/** Start a cluster with `password` through the CLI's function, run `use`, stop it. */
async function startOnce<T>(
  dataDir: string,
  port: number,
  password: string,
  use: (handle: Awaited<ReturnType<typeof startEmbeddedPostgres>>) => Promise<T>,
): Promise<T> {
  const entry = registerTestCluster({ dataDir, port, pgCtl });
  try {
    return await withPostgresClusterStart('cli/db-clients-served-address', async () => {
      const handle = await startEmbeddedPostgres(
        dataDir,
        port,
        password,
        join(dataDir, '..', 'logs'),
      );
      try {
        return await use(handle);
      } finally {
        await stopTestCluster(handle);
      }
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

describe.skipIf(SKIP_REASON !== '')(
  `every client of the install's database connects to 127.0.0.1${SKIP_REASON} @cap:installer-et-demarrer/moteur`,
  () => {
    it('with [::1] of the database port held from before the first start: no connection reaches it, the start succeeds and the role is moved', async () => {
      // Everything that changes a state of this process or opens something is
      // done inside the `try`, and put back or closed on every path out.
      const order = dns.getDefaultResultOrder();
      let held: Awaited<ReturnType<typeof holdV6OfAFreePort>> | null = null;
      try {
        dns.setDefaultResultOrder('ipv6first');
        const home = join(root, 'install');
        mkdirSync(home);
        const dataDir = join(home, 'pg-data');
        held = await holdV6OfAFreePort();
        const port = held.port;
        // The precondition that makes this test mean something.
        expect(
          (await dns.promises.lookup('localhost')).family,
          '`localhost` must resolve to ::1 first in this process; otherwise a client on the name would not reach the listener and this test proves nothing',
        ).toBe(6);

        // An install created before the per-install password: the role on the
        // shipped one. Then the start that moves the role, through every client
        // the CLI opens. A start that fails is reported with what reached the
        // listener, not instead of it.
        const outcome = await (async () => {
          try {
            await startOnce(dataDir, port, LEGACY_PG_PASSWORD, async () => undefined);
            return {
              error: null,
              ...(await startOnce(dataDir, port, PASSWORD, async (handle) => {
                const { db, close } = createClient(handle.url, { max: 1 });
                try {
                  await db.execute('SELECT 1');
                } finally {
                  await close();
                }
                return { url: handle.url, passwordReplaced: handle.passwordReplaced };
              })),
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        })();

        // The real result: nothing of the CLI's reached [::1] of the port, and
        // the start succeeded with the role moved, on 127.0.0.1.
        expect({ accepted: held.accepted, ...outcome }).toEqual({
          accepted: [],
          error: null,
          url: `postgresql://nodalai:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}/nodalai`,
          passwordReplaced: true,
        });
        expect(livePostmasterPid(dataDir)).toBeNull();
      } finally {
        dns.setDefaultResultOrder(order);
        await held?.close();
      }
    }, 360_000); // 300 s + 2 stops x Q
  },
);
