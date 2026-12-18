// install-db-client.test.ts — the CLI's clients of its database connect to the
// address the database listens on (127.0.0.1, INSTALL_PORT_ADDRESSES), never
// to the embedded-postgres package's default host, `localhost`.
//
// Why: Nodal does not hold [::1] of the database port (the table gives the
// database no twin, and `up` does not require [::1] free for it). A client
// built without an address connects by the name `localhost`, which can resolve
// to ::1 first, an address Nodal does not hold for the database.
//
// On real sockets, with the real package's client (no cluster is started):
// another program listens on [::1] of the port, and a stand-in on 127.0.0.1;
// the connection goes to 127.0.0.1 and never to [::1]. `localhost` is made to
// resolve to ::1 first in this process for the time of the case (the order
// Windows gives it), and the case checks that this holds: a client on the
// name would otherwise reach 127.0.0.1 too, and the case would prove nothing.

import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importEmbeddedPostgres } from '../lib/embedded-postgres-module.ts';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import { installDbClient } from '../lib/postgres.ts';

// Measured by the product's own probe: skipped only where nobody can listen
// on ::1, with the system's answer in the title.
const V6_ABSENT = await ipv6LoopbackNotice();
const V6 = V6_ABSENT === null;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A listener that counts the connections it gets and closes each at once. */
function counting(host: string, port: number): Promise<{ server: Server; count: () => number }> {
  let n = 0;
  const server = createServer((c) => {
    n += 1;
    c.destroy();
  });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen({ host, port, ipv6Only: host === '::1' }, () => done({ server, count: () => n }));
  });
}

/** A port with a counting listener on each loopback address. */
async function bothAddresses(): Promise<{
  port: number;
  v4: () => number;
  v6: () => number;
}> {
  for (;;) {
    const v4 = await counting('127.0.0.1', 0);
    const port = (v4.server.address() as { port: number }).port;
    const v6 = await counting('::1', port).catch(() => null);
    if (v6 === null) {
      await new Promise<void>((r) => v4.server.close(() => r()));
      continue;
    }
    cleanups.push(() => new Promise<void>((r) => v4.server.close(() => r())));
    cleanups.push(() => new Promise<void>((r) => v6.server.close(() => r())));
    return { port, v4: v4.count, v6: v6.count };
  }
}

describe.skipIf(!V6)(
  `the CLI's database clients connect to 127.0.0.1, never by the name localhost${V6 ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it('with another program on [::1] of the database port and `localhost` resolving to ::1 first, the client reaches 127.0.0.1 only', async () => {
      const order = dns.getDefaultResultOrder();
      cleanups.push(() => dns.setDefaultResultOrder(order));
      dns.setDefaultResultOrder('ipv6first');
      expect(
        (await dns.promises.lookup('localhost')).family,
        '`localhost` must resolve to ::1 first in this process; otherwise a client on the name would not reach [::1] and this case proves nothing',
      ).toBe(6);
      const at = await bothAddresses();
      const dir = mkdtempSync(join(tmpdir(), 'nodal-dbclient-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const EmbeddedPostgres = await importEmbeddedPostgres();
      // The real package, never started: only its client is used.
      const pg = new EmbeddedPostgres({
        databaseDir: dir,
        user: 'nodalai',
        password: 'not-a-real-password',
        port: at.port,
        persistent: true,
        onError: () => {},
        onLog: () => {},
      });
      for (const database of ['postgres', 'nodalai']) {
        const client = installDbClient(pg, database);
        await client.connect().catch(() => undefined);
        await client.end().catch(() => undefined);
      }
      expect({ v4: at.v4(), v6: at.v6() }).toEqual({ v4: 2, v6: 0 });
    });
  },
);
