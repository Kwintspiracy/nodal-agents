// pg-foreground-launcher.fixture.ts — the database part of a FOREGROUND
// `nodal-agents up`, in two forms, for the experiments of #1263 (CI only).
//
//   · `today`: the cluster started the way `up` starts it (`startEmbeddedPostgres`,
//     not detached), stopped the way `up`'s handler stops it (`pg.stop()` on
//     SIGINT and SIGTERM). The package's own stop-at-exit stays armed, as it is
//     in `up`;
//   · `pg_ctl`: the cluster started by `pg_ctl start -w`, hidden and not
//     detached, stopped by `pg_ctl stop -m fast` on the signals named in the
//     fifth argument (comma-separated);
//   · `pg_ctl_a3`: the same, in the form of experiment a3: the installation's
//     `bin` as the working folder, `-p` a constant, PGDATA in the environment,
//     no `-l`, pg_ctl's output a file this launcher opens (`postgres.log` in
//     the log folder). That output is an inherited descriptor, so libuv does
//     not give pg_ctl a hidden console of its own: it shares this launcher's;
//   · `pg_ctl_w`: pg_ctl's output not inherited (stdio ignore), so it gets a
//     hidden console of its own; the log as `-l postgres.log` in the log folder
//     given as the working folder; no `-p`; PGDATA in the environment;
//   · `pg_ctl_wp`: `pg_ctl_w` with pg_ctl's output in pipes this launcher
//     reads until pg_ctl has exited, keeping at most the last 16 KiB, then
//     lets go of. A pipe is not an inherited descriptor: pg_ctl still gets a
//     hidden console of its own.
//
// It writes `READY <its pid> <postmaster pid>` to the status file once the
// cluster answers, then waits to be signalled, closed or killed.
//
//   node --import tsx pg-foreground-launcher.fixture.ts <today|pg_ctl|pg_ctl_a3|pg_ctl_w|pg_ctl_wp> <dataDir> <port> <logDir> <signals> <statusFile>

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { importEmbeddedPostgresBinaries } from '../../lib/embedded-postgres-module.ts';
import { readPostmasterPid, startEmbeddedPostgres } from '../../lib/postgres.ts';

const [mode, dataDir, port, logDir, signals, statusFile] = process.argv.slice(2);
if (
  (mode !== 'today' &&
    mode !== 'pg_ctl' &&
    mode !== 'pg_ctl_a3' &&
    mode !== 'pg_ctl_w' &&
    mode !== 'pg_ctl_wp') ||
  dataDir === undefined ||
  port === undefined ||
  logDir === undefined ||
  signals === undefined ||
  statusFile === undefined
) {
  console.error(
    'usage: <today|pg_ctl|pg_ctl_a3|pg_ctl_w|pg_ctl_wp> <dataDir> <port> <logDir> <signals> <statusFile>',
  );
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
    if (mode === 'pg_ctl_wp') {
      const c = spawn(
        pgCtl,
        ['start', '-l', 'postgres.log', '-o', `-p ${port}`, '-w', '-t', '60'],
        {
          cwd: logDir,
          env: { ...process.env, PGDATA: dataDir },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      // Bounded where it is read: the last 16 KiB, whatever pg_ctl writes.
      const BOUND = 16 * 1024;
      let said = '';
      const take = (d: Buffer): void => {
        said = (said + d.toString()).slice(-BOUND);
      };
      c.stdout.on('data', take);
      c.stderr.on('data', take);
      c.on('exit', (exit) => {
        setTimeout(() => {
          c.stdout.destroy();
          c.stderr.destroy();
          say(`PGCTL_SAID ${JSON.stringify(said)}`);
          resolve(exit);
        }, 200);
      });
      return;
    }
    if (mode === 'pg_ctl_w') {
      const c = spawn(
        pgCtl,
        ['start', '-l', 'postgres.log', '-o', `-p ${port}`, '-w', '-t', '60'],
        {
          cwd: logDir,
          env: { ...process.env, PGDATA: dataDir },
          windowsHide: true,
          stdio: 'ignore',
        },
      );
      c.on('exit', (exit) => resolve(exit));
      return;
    }
    if (mode === 'pg_ctl_a3') {
      const fd = openSync(join(logDir, 'postgres.log'), 'a');
      const c = spawn(
        pgCtl,
        [
          'start',
          '-p',
          process.platform === 'win32' ? '.\\postgres' : './postgres',
          '-o',
          `-p ${port}`,
          '-w',
          '-t',
          '60',
        ],
        {
          cwd: dirname(pgCtl),
          env: { ...process.env, PGDATA: dataDir },
          windowsHide: true,
          stdio: ['ignore', fd, fd],
        },
      );
      closeSync(fd);
      c.on('exit', (exit) => resolve(exit));
      return;
    }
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
