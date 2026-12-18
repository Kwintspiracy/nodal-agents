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
// Linux CI only in practice: on CI Windows the embedded Postgres does not
// start (#1260). There the cases are skipped with that reason in their title,
// never silently.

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
import {
  LEGACY_PG_PASSWORD,
  livePostmasterPid,
  resolvePgCtl,
  startEmbeddedPostgres,
} from '../lib/postgres.ts';

const root = mkdtempSync(join(tmpdir(), 'nodal-pg-served-'));
const pgCtl = await resolvePgCtl();
const PASSWORD = 'nodal-served-address-test-password';

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The CI where the embedded Postgres does not start (#1260). */
const SKIP_REASON =
  process.platform === 'win32'
    ? ' [SKIPPED on Windows: the embedded Postgres does not start on CI Windows (#1260)]'
    : '';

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
    if (held)
      return {
        port,
        accepted,
        close: () => new Promise<void>((r) => server.close(() => r())),
      };
  }
  throw new Error('no port whose [::1] this test could hold, after 20 draws');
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
        await handle.stop();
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
      const order = dns.getDefaultResultOrder();
      dns.setDefaultResultOrder('ipv6first');
      const home = join(root, 'install');
      mkdirSync(home);
      const dataDir = join(home, 'pg-data');
      const held = await holdV6OfAFreePort();
      try {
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
            await startOnce(dataDir, held.port, LEGACY_PG_PASSWORD, async () => undefined);
            return {
              error: null,
              ...(await startOnce(dataDir, held.port, PASSWORD, async (handle) => {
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
          url: `postgresql://nodalai:${encodeURIComponent(PASSWORD)}@127.0.0.1:${held.port}/nodalai`,
          passwordReplaced: true,
        });
        expect(livePostmasterPid(dataDir)).toBeNull();
      } finally {
        dns.setDefaultResultOrder(order);
        await held.close();
      }
    }, 300_000);
  },
);
