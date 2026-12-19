// database-stage.fixture.ts — `up`'s database stage, held until the test
// releases it (#1311).
//
// Runs `withStartedDatabase`, the function `nodal-agents up` itself calls for
// everything before its services (start lock, config.json, the cluster and its
// password, migrations, journal, master key, seed), with `up`'s options left
// at their defaults, but for `--detach`, given as `up` is given it. Then, inside the stage, the start lock still held: says
// `DATABASE_STAGE_HELD <pid>`, waits until its standard input is closed, stops
// the database by the handle the stage handed back, and exits 0
// (database-stage-gate.ts). It never reaches the runner or the web.
//
// Any error is said the way `nodal-agents up` says it (`Error: <message>`,
// src/index.ts) and exits 1. Nothing is retried, nothing is stopped any other
// way: a stop that does not answer `stopped` is an error.

import chalk from 'chalk';
import { withStartedDatabase, type StartedDatabase } from '../../commands/up.ts';
import { CLUSTER_STOP_BUDGET_MS } from '../../lib/postgres.ts';
import { exitAfterWrites } from '../../lib/exit-after-writes.ts';
import { holdThenStop, inputClosed } from '../database-stage-gate.ts';

// Listened to before anything else: a release that comes before the stage is
// over is not missed.
const released = inputClosed(process.stdin);

try {
  await holdThenStop<StartedDatabase>(
    (then) => withStartedDatabase({ detach: process.argv.includes('--detach') }, then),
    (database) => database.pg.stop(CLUSTER_STOP_BUDGET_MS),
    { released, write: (line) => process.stdout.write(`${line}\n`) },
  );
} catch (err) {
  console.error(chalk.red('Error:'), err instanceof Error ? err.message : String(err));
  await exitAfterWrites(1);
}
await exitAfterWrites(0);
