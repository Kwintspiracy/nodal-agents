// connection-end.test.ts — a close of a `postgres` connection never waits for a
// server that is gone (issue #1281).
//
// The driver is the real one; only its transport is replaced, by the custom
// socket its README documents ("Custom socket"): a server held in memory, which
// lets the client in, takes its first query, never answers it, and then goes
// away (its socket closes). That is what a client sees when its database is
// stopped under it while a query runs. No network, no cluster.

import { describe, expect, it } from 'vitest';
import { Duplex } from 'node:stream';
import postgres from 'postgres';
import { CLOSE_BOUND_SECONDS, endConnections } from '../connection-end.ts';

/** AuthenticationOk, then ReadyForQuery (idle): the server lets the client in. */
const LET_IN = [Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), Buffer.from([0x5a, 0, 0, 0, 5, 0x49])];
/** The first byte of the client's Terminate message. */
const TERMINATE = 0x58;

interface InMemoryServer {
  socket: Duplex;
  /** Resolves once the client has sent something after its start-up message. */
  queryReceived: Promise<void>;
  /** Every message type byte the client sent after its start-up message. */
  received: number[];
  /** The server goes away: its socket closes, without an error. */
  vanish: () => void;
}

function inMemoryServer(): InMemoryServer {
  let startupSeen = false;
  let queryArrived: () => void = () => {};
  const queryReceived = new Promise<void>((resolve) => (queryArrived = resolve));
  const received: number[] = [];
  class ServerSocket extends Duplex {
    // The driver reads it to know whether to wait for 'close' (`end()`) and
    // whether to send its Terminate (`terminate()`).
    get readyState(): string {
      return this.destroyed ? 'closed' : 'open';
    }
    override _read(): void {}
    override _write(chunk: Buffer, _enc: BufferEncoding, done: (err?: Error | null) => void): void {
      if (!startupSeen) {
        startupSeen = true;
        // Answered on a later turn, as a socket does: the driver must not
        // receive while it is still inside its own write.
        setImmediate(() => {
          for (const message of LET_IN) this.push(message);
        });
      } else {
        received.push(chunk[0] ?? -1);
        queryArrived();
      }
      done();
    }
    // The client ended its side (after a Terminate): the server closes its own.
    override _final(done: (err?: Error | null) => void): void {
      this.push(null);
      done();
    }
  }
  const socket = new ServerSocket();
  return { socket, queryReceived, received, vanish: () => socket.destroy() };
}

/** A client of `server`: the real driver, one connection, no type fetch at start-up. */
function clientOf(server: InMemoryServer) {
  // `socket` is documented by the driver (README, "Custom socket") but absent
  // from its option types: passed in an object the types do not check for
  // extra properties.
  const options = { max: 1, fetch_types: false, onnotice: () => {}, socket: () => server.socket };
  return postgres(options);
}

/** True when `p` has not settled once the event loop has turned `turns` times. */
async function stillPending(p: Promise<unknown>, turns = 50): Promise<boolean> {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
  return !settled;
}

/** The code of the driver's error a query rejected with. */
async function rejectionCode(query: Promise<unknown>): Promise<string> {
  try {
    await query;
    return 'resolved';
  } catch (err) {
    return String((err as { code?: unknown }).code);
  }
}

describe('closing a postgres connection @cap:installer-et-demarrer/moteur', () => {
  it('the driver alone: a query cut by the server going away rejects, and an unbounded end() never settles', async () => {
    const server = inMemoryServer();
    const sql = clientOf(server);
    const query = sql`SELECT 1`.execute();
    const why = rejectionCode(query);
    await server.queryReceived;
    server.vanish();
    expect(await why).toBe('CONNECTION_CLOSED');

    // What `findMigrationGaps` did in its `finally`: the query is over, its
    // error said, and the close waits for a ReadyForQuery that cannot come.
    // If this turns false, the driver no longer needs the bound.
    expect(await stillPending(sql.end())).toBe(true);
  });

  it(
    'endConnections: the same close settles within its bound',
    async () => {
      const server = inMemoryServer();
      const sql = clientOf(server);
      const query = sql`SELECT 1`.execute();
      const why = rejectionCode(query);
      await server.queryReceived;
      server.vanish();
      expect(await why).toBe('CONNECTION_CLOSED');

      const started = Date.now();
      await expect(endConnections(sql)).resolves.toBeUndefined();
      const tookMs = Date.now() - started;
      // Settled by the bound, not before it (nothing else ends this close).
      expect(tookMs).toBeGreaterThanOrEqual(CLOSE_BOUND_SECONDS * 1000 - 100);
    },
    (CLOSE_BOUND_SECONDS + 10) * 1000,
  );

  it('endConnections: a connection with nothing running is closed at once, with its Terminate', async () => {
    const server = inMemoryServer();
    const sql = clientOf(server);
    // Its first query is answered: CommandComplete, then ReadyForQuery.
    const answered = server.queryReceived.then(() => {
      server.socket.push(
        Buffer.concat([
          Buffer.from([0x31, 0, 0, 0, 4]), // ParseComplete
          Buffer.from([0x32, 0, 0, 0, 4]), // BindComplete
          Buffer.from([0x6e, 0, 0, 0, 4]), // NoData
          Buffer.from([0x43, 0, 0, 0, 13]), // CommandComplete
          Buffer.from('SELECT 0\0', 'latin1'),
          Buffer.from([0x5a, 0, 0, 0, 5, 0x49]), // ReadyForQuery
        ]),
      );
    });
    const rows = await sql`SELECT 1`.execute();
    await answered;
    expect(rows.count).toBe(0);

    const started = Date.now();
    await endConnections(sql);
    expect(Date.now() - started).toBeLessThan(CLOSE_BOUND_SECONDS * 1000);
    expect(server.received.at(-1)).toBe(TERMINATE);
    expect(server.socket.destroyed).toBe(true);
  });
});
