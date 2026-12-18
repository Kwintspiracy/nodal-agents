// pg-foreground-launcher.fixture.ts — the database part of a FOREGROUND
// `nodal-agents up`, in two forms, for the experiments of #1263 (CI only).
//
//   · `today`: the cluster started the way `up` starts it (`startEmbeddedPostgres`,
//     not detached), stopped the way `up`'s handler stops it (`pg.stop()` on
//     SIGINT and SIGTERM). The package's own stop-at-exit stays armed, as it is
//     in `up`;
//   · `pg_ctl`: the cluster started by `pg_ctl start -w`, hidden and not
//     detached, stopped by `pg_ctl stop -m fast` on the signals named in the
//     fifth argument (comma-separated).
//
// It writes `READY <its pid> <postmaster pid>` to the status file once the
// cluster answers, then waits to be signalled, closed or killed.
//
//   node --import tsx pg-foreground-launcher.fixture.ts <today|pg_ctl> <dataDir> <port> <logDir> <signals> <statusFile>

import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importEmbeddedPostgresBinaries } from '../../lib/embedded-postgres-module.ts';
import { readPostmasterPid, startEmbeddedPostgres } from '../../lib/postgres.ts';

const [mode, dataDir, port, logDir, signals, statusFile] = process.argv.slice(2);
if (
  (mode !== 'today' && mode !== 'pg_ctl') ||
  dataDir === undefined ||
  port === undefined ||
  logDir === undefined ||
  signals === undefined ||
  statusFile === undefined
) {
  console.error('usage: <today|pg_ctl> <dataDir> <port> <logDir> <signals> <statusFile>');
  process.exit(2);
}

const say = (line: string): void => writeFileSync(statusFile, `${line}\n`, { flag: 'a' });

// Whatever stops this launcher before READY is written where the test reads:
// in its own console, nobody reads its stderr.
say(`STARTED ${process.pid}`);
process.on('uncaughtException', (err) => {
  say(`ERROR ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  say(`ERROR ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});

if (mode === 'today') {
  // A top-level await that rejects ends the module without the handlers
  // above: the failure is written here.
  const pg = await startEmbeddedPostgres(
    dataDir,
    Number(port),
    'probe-password-0123456789',
    logDir,
  ).catch((err: unknown) => {
    say(`ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
  // `up`'s handler, as it is: SIGINT and SIGTERM stop the database.
  let stopping = false;
  const stop = (cause: string): void => {
    if (stopping) return;
    stopping = true;
    say(`STOPPING ${cause}`);
    void pg.stop().then(() => {
      say('STOPPED');
      process.exit(0);
    });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
} else {
  const pgCtl = (await importEmbeddedPostgresBinaries())?.pg_ctl;
  if (typeof pgCtl !== 'string') throw new Error('pg_ctl is not in the package');
  const code = await new Promise<number | null>((resolve) => {
    const c = spawn(
      pgCtl,
      [
        'start',
        '-D',
        dataDir,
        '-o',
        `-p ${port}`,
        '-l',
        join(logDir, 'pg_ctl.log'),
        '-w',
        '-t',
        '60',
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    c.on('exit', (exit) => resolve(exit));
  });
  if (code !== 0) {
    say(`FAILED pg_ctl start exit ${String(code)}`);
    process.exit(1);
  }
  let stopping = false;
  for (const signal of signals.split(',').filter(Boolean)) {
    process.on(signal as NodeJS.Signals, () => {
      if (stopping) return;
      stopping = true;
      say(`STOPPING ${signal}`);
      const r = spawnSync(pgCtl, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '30'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      say(`STOPPED pg_ctl stop exit ${String(r.status)}`);
      process.exit(0);
    });
  }
}

say(`READY ${process.pid} ${String(readPostmasterPid(dataDir))}`);
setInterval(() => {}, 1 << 30);
