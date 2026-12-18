// postgres-start-windows.test.ts — EXPERIMENTS, not product code (#1260, #1263).
//
// Measurements made on the hosted Windows runner by the `console-windows` job
// of `ci-windows.yml`, before any form is chosen for starting the embedded
// Postgres without a window:
//
//   · 2a: why the postmaster exits during startup on this runner (#1260): its
//     own stderr and exit code, the account and its elevation, and what
//     Nodal's start says about it;
//   · 2b: whether `pg_ctl start -w`, launched hidden and NOT detached by a
//     launcher that then exits, starts the real cluster, outlives the launcher,
//     gives no program a console or a window (backends included: real
//     connections are open while the desktop is read), and stops by
//     `pg_ctl stop`; the same for `cmd.exe` around the package's `postgres`;
//   · the constant `cmd.exe` command line: every path and argument reaches the
//     program through a quoted environment variable, the line itself carries no
//     data. Which values arrive intact, measured, not assumed.
//
// Runs only where the job declares it (`NODAL_CONSOLE_PROBE=1`), never on a
// developer machine: it starts real clusters and may open windows.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { pickFreePort } from '@nodal-agents/test-kit';
import {
  importEmbeddedPostgres,
  importEmbeddedPostgresBinaries,
} from '../lib/embedded-postgres-module.ts';
import { startEmbeddedPostgres } from '../lib/postgres.ts';
import { consolesUnder, ON_WINDOWS, PROBE, read, step, treeOf } from './console-probe.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dirs: string[] = [];
const clusters: Array<{ pgCtl: string; data: string }> = [];

afterEach(async () => {
  // A cluster an experiment left running is stopped by its data directory,
  // never by a process number.
  for (const c of clusters.splice(0)) {
    if (existsSync(join(c.data, 'postmaster.pid'))) {
      await execa(c.pgCtl, ['stop', '-D', c.data, '-m', 'immediate', '-w', '-t', '30'], {
        reject: false,
      });
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'nodal-pg-probe-'));
  dirs.push(d);
  return d;
}

async function binaries(): Promise<{ postgres: string; initdb: string; pgCtl: string }> {
  const b = await importEmbeddedPostgresBinaries();
  const { postgres, initdb, pg_ctl: pgCtl } = b ?? {};
  if (typeof postgres !== 'string' || typeof initdb !== 'string' || typeof pgCtl !== 'string') {
    throw new Error(`the embedded Postgres binaries are not all there: ${JSON.stringify(b)}`);
  }
  return { postgres, initdb, pgCtl };
}

/** A real cluster in `data`, made by the package's initdb, trust authentication. */
async function initCluster(initdb: string, data: string): Promise<void> {
  const r = await execa(
    initdb,
    ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
    { reject: false, timeout: 180_000 },
  );
  step(`initdb ${data}: exit ${String(r.exitCode)}`);
  if (r.exitCode !== 0) {
    throw new Error(`initdb failed (${String(r.exitCode)}): ${String(r.stderr).slice(-2000)}`);
  }
}

function postmasterPid(data: string): number | null {
  const file = join(data, 'postmaster.pid');
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function tail(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8').slice(-3000) : '(no file)';
}

/**
 * Start a cluster through `launcher` (a script that starts it and exits), then
 * measure: launcher exit, postmaster alive after it, consoles and windows with
 * three real connections open, backends in the tree, `pg_ctl stop`, nothing
 * left.
 */
async function measureForm(
  form: string,
  launcher: string,
  args: string[],
  b: { pgCtl: string },
  data: string,
  port: number,
  log: string,
): Promise<void> {
  clusters.push({ pgCtl: b.pgCtl, data });
  const before = await read();
  const run = await execa(process.execPath, [launcher, ...args], {
    reject: false,
    timeout: 150_000,
  });
  step(`${form}: launcher exited (${String(run.exitCode)}): ${String(run.stdout)}`);
  await sleep(2_000);
  const pid = postmasterPid(data);
  const afterLauncher = await read();
  const postmaster = pid === null ? undefined : afterLauncher.procs.find((p) => p.pid === pid);
  console.log(
    `[console probe] ${form}: postmaster.pid ${String(pid)}, alive after the launcher: ${String(
      postmaster !== undefined,
    )}; log: ${JSON.stringify(tail(log))}`,
  );
  expect.soft(run.exitCode, `${form}: launcher exit`).toBe(0);
  expect(postmaster, `${form}: the postmaster outlives the launcher`).toBeDefined();
  if (postmaster === undefined) return;

  const parent = afterLauncher.procs.find((p) => p.pid === postmaster.ppid);
  const root = parent?.name.toLowerCase() === 'cmd.exe' ? parent.pid : postmaster.pid;

  // Real connections: each one is a backend the postmaster starts.
  const EmbeddedPostgres = await importEmbeddedPostgres();
  const session = new EmbeddedPostgres({
    databaseDir: data,
    user: 'postgres',
    password: 'unused-trust-authentication',
    port,
    persistent: true,
    onLog: () => {},
    onError: () => {},
  });
  const clients = [0, 1, 2].map(() => session.getPgClient('postgres', '127.0.0.1'));
  const backends: number[] = [];
  try {
    for (const c of clients) {
      await c.connect();
      const r = await c.query<{ pid: number }>('select pg_backend_pid() as pid');
      backends.push(Number(r.rows[0]?.pid));
    }
    await sleep(1_000);
    const open = await read();
    const seen = consolesUnder(before, open, root);
    const tree = treeOf(open.procs, root);
    console.log(
      `[console probe] ${form}: root ${parent?.name ?? 'postgres.exe'}:${root}, backends ${JSON.stringify(
        backends,
      )} in the tree: ${String(backends.every((p) => tree.has(p)))}; ${JSON.stringify(seen)}`,
    );
    expect
      .soft(
        backends.every((p) => tree.has(p)),
        `${form}: backends in the tree`,
      )
      .toBe(true);
    expect.soft(seen.consoles, `${form}: consoles`).toEqual([]);
    expect.soft(seen.newWindows, `${form}: windows`).toEqual([]);

    for (const c of clients) await c.end().catch(() => {});
    const stop = await execa(b.pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
      reject: false,
    });
    await sleep(1_000);
    const last = await read();
    const byPid = new Map(open.procs.map((p) => [p.pid, p.name]));
    const left = last.procs
      .filter((p) => tree.has(p.pid) && byPid.get(p.pid) === p.name)
      .map((p) => `${p.name}:${p.pid}`);
    console.log(
      `[console probe] ${form}: pg_ctl stop exit ${String(stop.exitCode)} ${String(
        stop.stdout,
      ).trim()}; left after the stop: ${JSON.stringify(left)}`,
    );
    expect.soft(stop.exitCode, `${form}: pg_ctl stop`).toBe(0);
    expect.soft(left, `${form}: nothing left`).toEqual([]);
  } finally {
    for (const c of clients) await c.end().catch(() => {});
  }
}

/** The constant line: names of variables only, one quoted variable per value. */
function constantLine(argCount: number): string {
  const args = Array.from({ length: argCount }, (_, i) => ` "%NODAL_SVC_ARG_${i}%"`).join('');
  return `""%NODAL_SVC_EXE%"${args} >> "%NODAL_SVC_LOG%" 2>&1"`;
}

function runThroughCmd(exe: string, args: string[], log: string): Promise<number | null> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  env['NODAL_SVC_EXE'] = exe;
  env['NODAL_SVC_LOG'] = log;
  args.forEach((a, i) => (env[`NODAL_SVC_ARG_${i}`] = a));
  const child = spawn(
    process.env['ComSpec'] ?? 'cmd.exe',
    ['/d', '/v:off', '/s', '/c', constantLine(args.length)],
    { windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true, env },
  );
  return new Promise((resolve) => child.on('exit', (code) => resolve(code)));
}

describe.runIf(PROBE && ON_WINDOWS)(
  'EXPERIMENT: the real embedded Postgres on the hosted runner (#1260, #1263) @cap:installer-et-demarrer/moteur',
  () => {
    it('2a: why the postmaster exits during startup on this machine', async () => {
      const b = await binaries();
      const user = await execa('whoami', [], { reject: false });
      const groups = await execa('whoami', ['/groups', '/fo', 'csv', '/nh'], { reject: false });
      const relevant = String(groups.stdout)
        .split(/\r?\n/)
        .filter((l) => /S-1-5-32-544|Mandatory Label/.test(l));
      console.log(
        `[console probe] 2a: account ${String(user.stdout).split('\\').pop()}; ${JSON.stringify(relevant)}`,
      );

      const dir = scratch();
      const data = join(dir, 'data');
      await initCluster(b.initdb, data);
      clusters.push({ pgCtl: b.pgCtl, data });
      const port = await pickFreePort();
      // The package's own start: `postgres -D … -p …`, nothing in between.
      const pm = execa(b.postgres, ['-D', data, '-p', String(port)], { reject: false });
      const ended = await Promise.race([pm, sleep(15_000).then(() => null)]);
      if (ended === null) {
        await execa(b.pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
          reject: false,
        });
      }
      const r = await pm;
      console.log(
        `[console probe] 2a: postgres directly: ${
          ended === null ? 'still running after 15 s (stopped by pg_ctl)' : 'exited'
        }, exit ${String(r.exitCode)}; stderr ${JSON.stringify(String(r.stderr).slice(0, 3000))}`,
      );

      // What Nodal's start says about it, word for word.
      const nodalData = join(dir, 'nodal-data');
      clusters.push({ pgCtl: b.pgCtl, data: nodalData });
      let said = 'started';
      try {
        const handle = await startEmbeddedPostgres(
          nodalData,
          await pickFreePort(),
          'probe-password',
          join(dir, 'logs'),
        );
        await handle.stop();
      } catch (err) {
        said = err instanceof Error ? err.message : String(err);
      }
      console.log(`[console probe] 2a: Nodal's start: ${JSON.stringify(said.slice(0, 3000))}`);
      expect(typeof r.exitCode === 'number' || ended === null).toBe(true);
    }, 300_000);

    it('2b: pg_ctl start -w, hidden and not detached, from a launcher that exits', async () => {
      const b = await binaries();
      const dir = scratch();
      const data = join(dir, 'data');
      await initCluster(b.initdb, data);
      const port = await pickFreePort();
      const log = join(dir, 'postgres.log');
      const launcher = join(dir, 'launcher.cjs');
      writeFileSync(
        launcher,
        `const { spawn } = require('node:child_process');
const [pgCtl, data, port, log] = process.argv.slice(2);
const c = spawn(pgCtl, ['start', '-D', data, '-o', '-p ' + port, '-l', log, '-w', '-t', '90'], { windowsHide: true, stdio: 'ignore' });
c.on('exit', (code) => { console.log('pg_ctl pid ' + c.pid + ' exit ' + code); process.exit(0); });
`,
      );
      await measureForm(
        '2b pg_ctl',
        launcher,
        [b.pgCtl, data, String(port), log],
        b,
        data,
        port,
        log,
      );
    }, 300_000);

    it('2b: cmd.exe around the package postgres, hidden and not detached, from a launcher that exits', async () => {
      const b = await binaries();
      const dir = scratch();
      const data = join(dir, 'data');
      await initCluster(b.initdb, data);
      const port = await pickFreePort();
      const log = join(dir, 'postgres.log');
      const launcher = join(dir, 'launcher.cjs');
      writeFileSync(
        launcher,
        `const { spawn } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const [postgres, data, port, log] = process.argv.slice(2);
const env = { ...process.env, NODAL_SVC_EXE: postgres, NODAL_SVC_ARG_0: '-D', NODAL_SVC_ARG_1: data, NODAL_SVC_ARG_2: '-p', NODAL_SVC_ARG_3: port, NODAL_SVC_LOG: log };
const line = ${JSON.stringify(constantLine(4))};
const c = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', line], { windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true, env });
const end = Date.now() + 60000;
const t = setInterval(() => {
  const said = existsSync(log) ? readFileSync(log, 'utf8') : '';
  if (said.includes('ready to accept connections') || Date.now() > end || c.exitCode !== null) {
    console.log('cmd pid ' + c.pid + ', cmd exit ' + c.exitCode);
    clearInterval(t);
    process.exit(0);
  }
}, 200);
`,
      );
      await measureForm(
        '2b cmd',
        launcher,
        [b.postgres, data, String(port), log],
        b,
        data,
        port,
        log,
      );
    }, 300_000);
  },
);

describe.runIf(PROBE && ON_WINDOWS)(
  'EXPERIMENT: which data directories pg_ctl start carries (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    // pg_ctl writes the postgres path, the data directory and the log IN CLEAR
    // into its own `cmd /C` line (pg_ctl.c start_postmaster): a value cmd
    // would read there is measured, folder by folder.
    const FOLDERS: Array<[string, string]> = [
      ['space, &, parentheses, non-ASCII', 'a b&c(d) é字'],
      ['percent', 'a%PATH%b'],
      ['exclamation', 'a!PATH!b'],
      ['caret', 'a^b'],
    ];

    it('initdb, pg_ctl start -w, one connection and pg_ctl stop, in folders holding characters cmd reads', async () => {
      const b = await binaries();
      const results: Record<string, string> = {};
      for (const [name, folder] of FOLDERS) {
        const base = join(scratch(), `q ${folder}`);
        mkdirSync(base, { recursive: true });
        const data = join(base, 'data');
        const log = join(base, 'postgres.log');
        const init = await execa(
          b.initdb,
          ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
          { reject: false, timeout: 180_000 },
        );
        if (init.exitCode !== 0) {
          results[name] = `initdb exit ${String(init.exitCode)}`;
          console.log(
            `[console probe] pg_ctl folder, ${name}: initdb exit ${String(init.exitCode)}: ${JSON.stringify(
              String(init.stderr).slice(-1500),
            )}`,
          );
          continue;
        }
        clusters.push({ pgCtl: b.pgCtl, data });
        const port = await pickFreePort();
        const start = await execa(
          b.pgCtl,
          ['start', '-D', data, '-o', `-p ${port}`, '-l', log, '-w', '-t', '60'],
          { reject: false, timeout: 120_000, stdio: 'ignore' },
        );
        let connected = 'no';
        if (start.exitCode === 0) {
          const EmbeddedPostgres = await importEmbeddedPostgres();
          const client = new EmbeddedPostgres({
            databaseDir: data,
            user: 'postgres',
            password: 'unused-trust-authentication',
            port,
            persistent: true,
            onLog: () => {},
            onError: () => {},
          }).getPgClient('postgres', '127.0.0.1');
          try {
            await client.connect();
            const r = await client.query<{ d: string }>('show data_directory');
            connected = String(r.rows[0]?.d);
          } catch (err) {
            connected = `failed: ${(err as Error).message}`;
          } finally {
            await client.end().catch(() => {});
          }
        }
        const stop = await execa(b.pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
          reject: false,
        });
        results[name] =
          `start ${String(start.exitCode)}, stop ${String(stop.exitCode)}, ` +
          `data_directory reported ${JSON.stringify(connected)}, expected ${JSON.stringify(data)}`;
        console.log(
          `[console probe] pg_ctl folder, ${name}: ${results[name]}; log ${JSON.stringify(tail(log).slice(-800))}`,
        );
      }
      // A measurement: each outcome is in the log above.
      expect(Object.keys(results)).toEqual(FOLDERS.map(([n]) => n));
    }, 600_000);
  },
);

describe.runIf(PROBE && ON_WINDOWS)(
  'EXPERIMENT: what a constant cmd.exe line carries through quoted variables (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    const ECHO = `require('node:fs'); console.log('ARGV ' + JSON.stringify(process.argv.slice(2)));\n`;
    // Each case names a folder (holding the program and the log) and an argument.
    const CARRIED: Array<[string, string]> = [
      ['space', 'a b'],
      ['ampersand', 'a&b'],
      ['percent', 'a%PATH%b%'],
      ['caret', 'a^b'],
      ['exclamation', 'a!PATH!b'],
      ['parentheses', 'a(b)c'],
      ['non-ASCII', 'é字ü'],
    ];
    // Values a quoted variable is expected NOT to carry: measured and said.
    const DOUBTFUL: Array<[string, string]> = [
      ['double quote', 'a"b'],
      ['trailing backslash', 'C:\\x\\'],
      ['empty', ''],
    ];

    async function carry(name: string, value: string, inFolder: boolean) {
      const base = scratch();
      const folder = inFolder ? join(base, `q ${value}`) : join(base, 'plain');
      mkdirSync(folder, { recursive: true });
      const script = join(folder, 'echo.cjs');
      writeFileSync(script, ECHO);
      const log = join(folder, 'out.log');
      const sent = [value, 'last'];
      const code = await runThroughCmd(process.execPath, [script, ...sent], log);
      const said = existsSync(log) ? readFileSync(log, 'utf8') : '(no log)';
      const line = /ARGV (.*)/.exec(said)?.[1];
      const got = line === undefined ? null : (JSON.parse(line) as string[]);
      const carried = JSON.stringify(got) === JSON.stringify(sent);
      console.log(
        `[console probe] cmd line, ${name}${inFolder ? ' (folder and argument)' : ' (argument)'}: carried ${String(
          carried,
        )}, cmd exit ${String(code)}, sent ${JSON.stringify(sent)}, got ${JSON.stringify(got)}, log ${JSON.stringify(
          said.slice(0, 400),
        )}`,
      );
      return { carried, code };
    }

    it('carries a space, &, %, ^, !, parentheses and non-ASCII in paths and arguments intact', async () => {
      const results: Record<string, boolean> = {};
      for (const [name, value] of CARRIED) results[name] = (await carry(name, value, true)).carried;
      expect(results).toEqual(Object.fromEntries(CARRIED.map(([n]) => [n, true])));
    }, 300_000);

    it('measures the values it may not carry: a double quote, a trailing backslash, an empty value', async () => {
      // A measurement: whether each arrived is in the log above; what is
      // asserted is that cmd.exe ran the line and ended for each.
      for (const [name, value] of DOUBTFUL) {
        expect((await carry(name, value, false)).code, name).not.toBeNull();
      }
    }, 300_000);
  },
);
