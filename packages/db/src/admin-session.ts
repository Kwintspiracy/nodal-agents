// admin-session.ts — ONE session on a Postgres server, for what the CLI checks
// and prepares on its embedded cluster before anything else runs on it: the
// role's password, the database, pgvector (#1297).
//
// Why here and not through the embedded-postgres package's own client: loading
// that package's JavaScript registers `async-exit-hook` on SIGINT, SIGTERM,
// SIGHUP and SIGBREAK, which ends the process with 128+n a few ticks after the
// signal. Since #1263 `pg_ctl` starts the cluster, so that hook has nothing to
// stop, and it cut `up`'s own shutdown before the database was stopped. The
// CLI takes only the package's PROGRAMS now (its platform package, through
// `binary.js`); its sessions are opened here. Only packages/db imports a
// driver (dep-cruiser `only-db-imports-pg`).
//
// Why node-postgres (`pg`) and not the `postgres` driver of the pool: `pg` is
// the client the package handed out until now, so the behaviour is the same;
// and `postgres` opens its connection again, without end, when the server
// closes it during the start-up exchange (`closed()` → `reconnect()` while
// the first query waits, measured: 973 connections in 15 s against a server
// that closes each one). A session killed in the middle of its authentication
// must reject, as `pg` does ("Connection terminated unexpectedly"), not wait.
//
// Where it connects: the address the install's database is served on
// (INSTALL_PORT_ADDRESSES), and no other. The caller gives a port, never a
// host: a session by the name `localhost`, which can resolve to `::1` first,
// an address Nodal does not hold for its database, cannot be written.
//
// What the session carries out of the process: nothing but the server's
// answers. The password is passed as an option, never in a URL or a message;
// a failed statement's text (an `ALTER ROLE … PASSWORD …`) is not put in the
// error by `pg`.

// The declaration of `pg` (pg-client.d.ts) is a script, not a module: an
// `import` cannot reach it, and a program that compiles this file from
// another package (apps/cli) would not see it without this reference.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./pg-client.d.ts" />
import pg from 'pg';
import { INSTALL_PORT_ADDRESSES } from '@nodal-agents/shared/loopback-twin';

export interface AdminSessionOptions {
  port: number;
  user: string;
  password: string;
  database: string;
}

/** The surface the CLI uses: one connection, one statement at a time. */
export interface AdminSession {
  /** Opens the connection: authenticates, or rejects with the server's SQLSTATE in `code`. */
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

export function openAdminSession(options: AdminSessionOptions): AdminSession {
  const client = new pg.Client({
    host: INSTALL_PORT_ADDRESSES.postgres.served,
    port: options.port,
    user: options.user,
    password: options.password,
    database: options.database,
    connectionTimeoutMillis: 10_000,
  });
  // A session the server ends between two statements (a stop) is said by the
  // next statement's rejection; without a listener, the event would end the
  // process instead.
  client.on('error', () => {});
  return {
    connect: () => client.connect(),
    query: async (text) => (await client.query(text)).rows,
    end: () => client.end(),
  };
}
