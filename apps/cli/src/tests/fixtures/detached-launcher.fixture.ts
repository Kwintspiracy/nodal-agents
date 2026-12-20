// detached-launcher.fixture.ts — a stand-in for `nodal-agents up` around its
// database, and for the version before #1263.
//
// It starts the embedded cluster, says READY, waits for the test's GO on stdin,
// then ends the way it is told:
//   · `exits`: `process.exit(0)` and nothing else, the way `up --detach` ends;
//   · `stops`: the database's one stop (`pg.stop`, i.e. `stopCluster`), then
//     `STOPPED state=<result>`, then `process.exit(0)`: a foreground `up` on
//     Ctrl+C. The stop is asked again while the system does not answer, within
//     the budget the test gives (`stopRealCluster`, #1330);
//   · `waits`: waits forever, for the test to kill it: a launcher that is killed;
//   · `package`: what every version before #1263 did, in its order: the
//     cluster created and started by the embedded-postgres package itself (a
//     CHILD of this process), then the database `nodalai` created on it
//     (`CREATE DATABASE`, main's `startEmbeddedPostgres`: initdb makes only
//     `postgres` and the templates; created here through the CLI's session,
//     since what matters is the database, not the client); then it waits
//     forever. Not imitated: the
//     role's password check and pgvector, which change nothing of how the
//     cluster runs or stops.
// The test runs it as a child process and looks at what is left of the cluster.
//
//   node --import tsx detached-launcher.fixture.ts <dataDir> <port> <mode> <stop budget ms>

import { loadEmbeddedPostgres } from '@nodal-agents/test-kit';
import { installSession, readPostmasterPid, startEmbeddedPostgres } from '../../lib/postgres.ts';
import { stopRealCluster } from '../cluster-probe.ts';

// The same in the test file: importing this script would run it.
const FIXTURE_PASSWORD = 'detached-launcher-password-0123456789';
const MODES = ['exits', 'stops', 'waits', 'package'] as const;
type Mode = (typeof MODES)[number];

const [dataDir, port, mode, budget] = process.argv.slice(2) as [string?, string?, Mode?, string?];
const stopBudgetMs = Number(budget);
if (
  dataDir === undefined ||
  port === undefined ||
  mode === undefined ||
  !MODES.includes(mode) ||
  !Number.isInteger(stopBudgetMs) ||
  stopBudgetMs <= 0
) {
  console.error(`usage: <dataDir> <port> <${MODES.join('|')}> <stop budget ms>`);
  process.exit(2);
}

const forever = (): Promise<never> => new Promise<never>(() => setInterval(() => {}, 60_000));
const go = (): Promise<void> =>
  new Promise<void>((resolve) => {
    process.stdin.once('data', () => resolve());
    process.stdin.once('end', () => resolve());
  });

if (mode === 'package') {
  // The start of every version before #1263, word for word in what it asks the
  // package: create, then start; the postmaster is this process's child.
  // The package's module, which the product no longer loads (#1297): through
  // test-kit, its exit hook repaired.
  const { ctor: EmbeddedPostgres } = await loadEmbeddedPostgres();
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'nodalai',
    password: FIXTURE_PASSWORD,
    port: Number(port),
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  const admin = installSession(Number(port), FIXTURE_PASSWORD, 'postgres');
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE nodalai');
  } finally {
    await admin.end();
  }
  console.log(`READY pid=${readPostmasterPid(dataDir)}`);
  await forever();
}

const pg = await startEmbeddedPostgres(dataDir, Number(port), FIXTURE_PASSWORD, `${dataDir}-logs`);
// The test holds the postmaster while this launcher, hence the cluster, is
// surely alive, then says GO (or closes stdin): from then on its cleanup can
// only reach this postmaster, never a process that later got its pid (#841).
console.log(`READY pid=${readPostmasterPid(dataDir)}`);
if (mode === 'waits') await forever();
await go();
if (mode === 'stops') {
  const result = await stopRealCluster('the stop of the launcher', () => pg.stop(), stopBudgetMs);
  console.log(`STOPPED state=${result.state}`);
}
process.exit(0);
