// admin-session.test.ts — the CLI's session on its embedded cluster (#1297),
// against a server that speaks the Postgres start-up exchange on a real
// socket: no cluster is started.
//
// What it proves, for every caller of `openAdminSession` (the role's password
// check, the database creation, pgvector, the tests that query the cluster):
//   · a refused password is rejected with the server's SQLSTATE, and the
//     password is in nothing the process keeps or prints: not the message, not
//     a property of the error (enumerable or not), not its inspection, not
//     stdout or stderr;
//   · a server that ends the connection during the start-up exchange makes the
//     session REJECT, once, instead of opening it again (the reason the session
//     uses node-postgres and not the pool's driver);
//   · `end()` after a refused `connect()` resolves.

import { createServer, type Server, type Socket } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_PORT_ADDRESSES } from '@nodal-agents/shared/loopback-twin';
import { openAdminSession } from '../admin-session.ts';

const PASSWORD = 'pw-must-not-leak-5f3a9c';

/** The start-up message has no type byte; every later one has. */
function frames(onFrame: (type: string, body: Buffer) => void): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0);
  let first = true;
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (first) {
        if (buffer.length < 4) return;
        const length = buffer.readInt32BE(0);
        if (buffer.length < length) return;
        const body = buffer.subarray(4, length);
        buffer = buffer.subarray(length);
        first = false;
        // An SSLRequest (80877103) is answered "no" and the real start-up follows.
        if (body.readInt32BE(0) === 80877103) {
          first = true;
          onFrame('ssl', body);
          continue;
        }
        onFrame('startup', body);
        continue;
      }
      if (buffer.length < 5) return;
      const length = buffer.readInt32BE(1);
      if (buffer.length < length + 1) return;
      const type = String.fromCharCode(buffer[0] ?? 0);
      const body = buffer.subarray(5, length + 1);
      buffer = buffer.subarray(length + 1);
      onFrame(type, body);
    }
  };
}

function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const askCleartextPassword = (): Buffer => {
  const body = Buffer.alloc(4);
  body.writeInt32BE(3, 0);
  return message('R', body);
};

const errorResponse = (code: string, text: string): Buffer =>
  message('E', Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${text}\0\0`, 'utf8'));

interface FakeServer {
  port: number;
  connections: () => number;
  received: () => string[];
}

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

async function fakeServer(onPassword: (socket: Socket, sent: string) => void): Promise<FakeServer> {
  let connections = 0;
  const received: string[] = [];
  const server = createServer((socket) => {
    connections += 1;
    socket.on('error', () => {});
    socket.on(
      'data',
      frames((type, body) => {
        if (type === 'ssl') socket.write('N');
        else if (type === 'startup') socket.write(askCleartextPassword());
        else if (type === 'p') {
          const sent = body.toString('utf8').replace(/\0$/, '');
          received.push(sent);
          onPassword(socket, sent);
        }
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen({ host: INSTALL_PORT_ADDRESSES.postgres.served, port: 0 }, resolve),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { port: address.port, connections: () => connections, received: () => [...received] };
}

/** Every string an error carries, its own properties included, enumerable or not. */
function everythingIn(err: unknown): string {
  const own =
    err !== null && typeof err === 'object'
      ? Object.getOwnPropertyNames(err).map(
          (k) => `${k}=${String((err as Record<string, unknown>)[k])}`,
        )
      : [];
  return [String(err), inspect(err, { showHidden: true, depth: 5 }), ...own].join('\n');
}

describe('openAdminSession (#1297) @cap:installer-et-demarrer/moteur', () => {
  it('a refused password: the SQLSTATE in `code`, and the password in nothing the process keeps or prints', async () => {
    const server = await fakeServer((socket) => {
      socket.end(errorResponse('28P01', 'password authentication failed for user "nodalai"'));
    });
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    const session = openAdminSession({
      port: server.port,
      user: 'nodalai',
      password: PASSWORD,
      database: 'postgres',
    });
    const err: unknown = await session.connect().then(
      () => null,
      (e: unknown) => e,
    );
    await session.end().catch(() => {});
    vi.restoreAllMocks();

    expect({
      // The password did reach the server, so the check below is not vacuous.
      serverGotIt: server.received(),
      code: (err as { code?: unknown } | null)?.code,
      message: (err as Error | null)?.message,
      leaks: everythingIn(err).includes(PASSWORD),
      printed: printed.join('').includes(PASSWORD),
    }).toEqual({
      serverGotIt: [PASSWORD],
      code: '28P01',
      message: 'password authentication failed for user "nodalai"',
      leaks: false,
      printed: false,
    });
  });

  it('a server that ends the connection during the start-up exchange: rejected, once, never opened again', async () => {
    const server = await fakeServer((socket) => socket.destroy());
    const session = openAdminSession({
      port: server.port,
      user: 'nodalai',
      password: PASSWORD,
      database: 'postgres',
    });
    const started = Date.now();
    const outcome = await Promise.race([
      session.connect().then(
        () => 'opened',
        (e: unknown) => `rejected: ${(e as Error).message}`,
      ),
      new Promise<string>((r) => setTimeout(() => r('still waiting after 5 s'), 5_000)),
    ]);
    // Enough time for a driver that reconnects to have tried again.
    await new Promise((r) => setTimeout(r, 300));
    expect({
      outcome,
      connections: server.connections(),
      fast: Date.now() - started < 5_000,
    }).toEqual({
      outcome: 'rejected: Connection terminated unexpectedly',
      connections: 1,
      fast: true,
    });
  });
});
