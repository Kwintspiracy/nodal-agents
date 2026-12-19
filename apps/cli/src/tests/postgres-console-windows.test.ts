// postgres-console-windows.test.ts — the embedded database opens no window,
// whatever launched it, and starts under an administrator account (#1263).
//
// Before #1263 the postmaster was spawned by Nodal itself. Under `up
// --detach` it had no console, so every backend it started got a NEW console,
// with a window on the desktop (about twenty in twelve seconds). And under an
// administrator account it did not start at all: Postgres refuses to run with
// administrative rights, and only `pg_ctl` drops them (#1260).
//
// Now `pg_ctl start` starts it, hidden and with no output of Nodal's own
// (`postgres-launch.ts`): pg_ctl gets a console with no window, and the
// server and its backends share it. What is measured here, on the real
// database, from the process table and the desktop (`console-probe.ts`):
//   · no console created for any process of the database's tree, and no new
//     visible console window, whether the launcher had a console or none;
//   · the database outlives the launcher, and the one stop stops it.
//
// This file can OPEN WINDOWS on the machine that runs it while a defect is
// there. Its cases run only under `NODAL_CONSOLE_PROBE=1` (set by the
// `console-windows` job of `ci-windows.yml`) AND in GitHub Actions
// (`GITHUB_ACTIONS=true`); with the variable alone they are skipped, the
// reason in the title (`console-probe.ts`). Never on a developer machine.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import { importEmbeddedPostgres } from '../lib/embedded-postgres-module.ts';
import { findFreePort } from '../lib/ports.ts';
import { installDbClient, livePostmasterPid, stopCluster } from '../lib/postgres.ts';
import {
  consolesUnder,
  ON_WINDOWS,
  OPENS_WINDOWS_ALLOWED,
  OPENS_WINDOWS_SKIPPED,
  PROBE,
  read,
  step,
  until,
} from './console-probe.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/detached-launcher.fixture.ts', import.meta.url));
// The fixture's own; importing it would run it.
const PASSWORD = 'detached-launcher-password-0123456789';

const roots: string[] = [];
const held: ProcessWatch[] = [];

afterAll(async () => {
  for (const root of roots) {
    const dataDir = join(root, 'pg-data');
    if (livePostmasterPid(dataDir) !== null) await stopCluster(dataDir, 60_000);
  }
  for (const watch of held.splice(0)) {
    if (watch.alive()) watch.kill();
    watch.release();
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}, 180_000);

async function query(dataDir: string, port: number): Promise<number> {
  const EmbeddedPostgres = await importEmbeddedPostgres();
  const client = installDbClient(
    new EmbeddedPostgres({
      databaseDir: dataDir,
      user: 'nodalai',
      password: PASSWORD,
      port,
      persistent: true,
      onLog: () => {},
      onError: () => {},
    }),
    'nodalai',
  );
  await client.connect();
  try {
    return Number((await client.query('select 1 + 1 as two')).rows[0]?.two);
  } finally {
    await client.end();
  }
}

/** A launcher of the fixture: started on `start()`, told GO on `go()`, which returns its exit code. */
interface Launcher {
  start(): void;
  output(): string;
  ended(): boolean;
  go(): Promise<number | null>;
}

/** The fixture with no console at all (DETACHED_PROCESS), as `up --detach` and a service run. */
function withNoConsole(dataDir: string, port: number): Launcher {
  let output = '';
  let ended = false;
  let child: ReturnType<typeof spawn> | null = null;
  let exited: Promise<number | null> = Promise.resolve(null);
  return {
    start() {
      child = spawn(
        process.execPath,
        ['--import', 'tsx', fixture, dataDir, String(port), 'exits'],
        {
          cwd: cliDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: true,
        },
      );
      child.stdout?.on('data', (b: Buffer) => (output += b.toString()));
      child.stderr?.on('data', (b: Buffer) => (output += b.toString()));
      exited = new Promise((resolve) => child?.once('exit', resolve));
      void exited.then(() => (ended = true));
    },
    output: () => output,
    ended: () => ended,
    async go() {
      child?.stdin?.end('GO\n');
      return exited;
    },
  };
}

// Runs in a console of its own (`cmd /c start`): starts the fixture on the
// START file, sharing that console, relays its output to the status file and
// its GO from the GO file.
const CONSOLE_WRAPPER = `
const { spawn } = require('node:child_process');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const [status, startFile, goFile, cliDir, ...args] = process.argv.slice(2);
writeFileSync(status, 'WRAPPER ' + process.pid + '\\n');
const wait = (file, then) => { const t = setInterval(() => { if (existsSync(file)) { clearInterval(t); then(); } }, 100); };
wait(startFile, () => {
  const c = spawn(process.execPath, args, { cwd: cliDir, stdio: ['pipe', 'pipe', 'inherit'] });
  c.stdout.on('data', (d) => appendFileSync(status, d));
  wait(goFile, () => c.stdin.end('GO\\n'));
  c.on('exit', (code) => { appendFileSync(status, '\\nEXIT ' + code + '\\n'); process.exit(0); });
});
`;

/** The fixture in a console of its own, minimised, as a person's terminal runs it. */
async function withAConsole(root: string, dataDir: string, port: number): Promise<Launcher> {
  const wrapper = join(root, 'wrapper.cjs');
  const status = join(root, 'status.txt');
  const startFile = join(root, 'START');
  const goFile = join(root, 'GO');
  writeFileSync(wrapper, CONSOLE_WRAPPER);
  writeFileSync(status, '');
  const args = [
    wrapper,
    status,
    startFile,
    goFile,
    cliDir,
    '--import',
    'tsx',
    fixture,
    dataDir,
    String(port),
    'exits',
  ];
  spawn(
    process.env['ComSpec'] ?? 'cmd.exe',
    [
      '/d',
      '/s',
      '/c',
      `"start "nodal-console-probe" /min "${process.execPath}" ${args.map((a) => `"${a}"`).join(' ')}"`,
    ],
    { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true },
  );
  const said = (): string => readFileSync(status, 'utf8');
  await until('the console wrapper is up', () => /WRAPPER \d+/.test(said()), 60_000);
  // Its console window is there now, before `before` is read.
  await new Promise((r) => setTimeout(r, 1_000));
  return {
    start: () => writeFileSync(startFile, ''),
    output: said,
    ended: () => /EXIT /.test(said()),
    async go() {
      writeFileSync(goFile, '');
      await until('the launcher exits', () => /EXIT -?\d+/.test(said()), 60_000);
      return Number(/EXIT (-?\d+)/.exec(said())?.[1]);
    },
  };
}

describe.runIf(PROBE && !ON_WINDOWS)('console probe declared off Windows', () => {
  it('fails: NODAL_CONSOLE_PROBE is a Windows measurement', () => {
    throw new Error('NODAL_CONSOLE_PROBE=1 on a system that is not Windows');
  });
});

describe.runIf(PROBE && ON_WINDOWS && !OPENS_WINDOWS_ALLOWED)(
  'console probe declared outside CI',
  () => {
    it.skip(OPENS_WINDOWS_SKIPPED, () => {});
  },
);

describe.runIf(OPENS_WINDOWS_ALLOWED && ON_WINDOWS)(
  'the embedded database opens no window and outlives its launcher (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    for (const kind of ['with no console (up --detach, a service)', 'with a console'] as const) {
      it(`a launcher ${kind}: no console for any process of the database, no new window`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'nodal-pg-console-'));
        roots.push(root);
        const dataDir = join(root, 'pg-data');
        const port = await findFreePort('postgres', 26100);
        const launcher = kind.startsWith('with no console')
          ? withNoConsole(dataDir, port)
          : await withAConsole(root, dataDir, port);
        // Read once the launcher (and its console, if it has one) is there,
        // before the database is started.
        const before = await read();
        step(`${kind}: read before`);
        launcher.start();
        await until(
          'the launcher says READY',
          () => /READY pid=\d+/.test(launcher.output()) || launcher.ended(),
          240_000,
        );
        const pid = Number(/READY pid=(\d+)/.exec(launcher.output())?.[1]);
        expect(Number.isInteger(pid), launcher.output()).toBe(true);
        held.push(await watchProcess(pid));
        // Backends: the processes that each got a console before #1263.
        for (let i = 0; i < 3; i++) expect(await query(dataDir, port)).toBe(2);
        await new Promise((r) => setTimeout(r, 2_000));
        const seen = consolesUnder(before, await read(), pid);
        step(`${kind}: ${JSON.stringify(seen)}`);
        expect(seen.tree.length, 'the database has backends to look at').toBeGreaterThan(1);
        expect(seen.consoles).toEqual([]);
        expect(seen.newWindows).toEqual([]);

        expect(await launcher.go()).toBe(0);
        expect(await query(dataDir, port)).toBe(2);
        expect(await stopCluster(dataDir, 60_000)).toEqual({ state: 'stopped', pid });
      }, 360_000);
    }

    it('under an administrator account, the database starts (pg_ctl drops the rights Postgres refuses)', async () => {
      // The hosted runner's account is an administrator: this case measures
      // that, rather than assuming it.
      const groups = await execa('whoami', ['/groups'], { reject: false });
      expect(groups.stdout).toContain('S-1-16-12288'); // Mandatory Label\High Mandatory Level
      const root = mkdtempSync(join(tmpdir(), 'nodal-pg-admin-'));
      roots.push(root);
      const dataDir = join(root, 'pg-data');
      const port = await findFreePort('postgres', 26200);
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', fixture, dataDir, String(port), 'stops'],
        { cwd: cliDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      let output = '';
      child.stdout.on('data', (b: Buffer) => (output += b.toString()));
      child.stderr.on('data', (b: Buffer) => (output += b.toString()));
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      let ended = false;
      void exited.then(() => (ended = true));
      await until('the launcher says READY', () => /READY pid=\d+/.test(output) || ended, 240_000);
      expect(output).toMatch(/READY pid=\d+/);
      expect(await query(dataDir, port)).toBe(2);
      child.stdin.end('GO\n');
      expect(await exited).toBe(0);
      expect(output).toContain('STOPPED state=stopped');
    }, 360_000);
  },
);
