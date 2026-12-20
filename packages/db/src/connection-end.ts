// connection-end.ts — the one way packages/db closes a `postgres` connection
// (the pool of `createClient`, and the connections of migrate.ts).
//
// ⚠️ `sql.end()` WITHOUT A BOUND CAN WAIT FOREVER, read in the driver's code
// (postgres@3.4.9, src/connection.js). When the server goes away while a query
// is running (a database stopped under its client: `nodal-agents down` during
// `up`, a postmaster that falls), the socket's `close` rejects that query
// (`closed()` → `error()` → `errored()`), but leaves it as the connection's
// current query: only the server's ReadyForQuery clears it. `end()` then sees a
// query still running and waits for `terminate()`, which only that
// ReadyForQuery, or the bound below, ever calls. The socket is gone and its
// timers are cancelled: the wait never settles, and nothing is left in the
// event loop to hold the process (issue #1281: `up` ended with code 0 at
// "Checking the migration journal…", its error never said).
//
// The bound is the driver's documented teardown (README, "Teardown / Cleanup"):
// past it, the queries still pending are rejected with CONNECTION_DESTROYED
// and the connections destroyed. Nothing is hidden by it: a query cut by the
// bound rejects to its caller, and a query the server's departure had already
// rejected has said so to its own.

import type postgres from 'postgres';

/**
 * How long a close waits for the queries still running before it destroys the
 * connections, in seconds (the driver's unit). A close with nothing running is
 * immediate; this only bounds a close that would otherwise wait for a server
 * that is gone, or for a query that has not finished.
 */
export const CLOSE_BOUND_SECONDS = 5;

/** Close every connection of `sql`, within `CLOSE_BOUND_SECONDS`. */
export function endConnections(sql: postgres.Sql): Promise<void> {
  return sql.end({ timeout: CLOSE_BOUND_SECONDS });
}
