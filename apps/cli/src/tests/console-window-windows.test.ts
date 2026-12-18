// console-window-windows.test.ts — nothing Nodal starts to outlive its launcher
// may give a program it starts a console of its own (#1263).
//
// On Windows a console program started by a process that has no console gets a
// NEW console, and a new console has a window on the desktop. A process spawned
// by Node with `detached: true` has no console (libuv adds DETACHED_PROCESS), so
// every console program it starts opens a window: each backend of the embedded
// Postgres under `up --detach` did (#1263, about twenty windows in twelve
// seconds).
//
// What this file measures, from the process table and the desktop of the
// machine that runs it:
//
//   · CONSOLES: a console created for a process has its host (`conhost.exe`, or
//     `OpenConsole.exe`) as a CHILD of that process. A program started the way
//     Nodal starts a long-lived service, and every process under it, must have
//     no such child: they all share one console, hidden, that they inherit;
//   · WINDOWS: the visible top-level console windows (classes
//     `ConsoleWindowClass`, `CASCADIA_HOSTING_WINDOW_CLASS`) that appear during
//     the start. Read only where the session has a desktop; the reading says
//     whether it had one, so a zero on a machine without one is not taken for
//     proof.
//
// The program started is a stand-in, not Postgres: the embedded Postgres does
// not start on the hosted Windows runner (#1260). It starts console programs the
// way the postmaster starts its backends: a plain CreateProcess, with no console
// flag and no window flag (libuv with neither `detached` nor `windowsHide`).
//
// This file OPENS WINDOWS on the machine that runs it while the defect is there.
// It runs only where the job declares it (`NODAL_CONSOLE_PROBE=1`, set by the
// `console-windows` job of `ci-windows.yml`), never on a developer machine.

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import {
  armDetachedPostgresSpawn,
  importEmbeddedPostgresBinaries,
} from '../lib/embedded-postgres-module.ts';
import { spawnWiring } from '../lib/processes.ts';
import { consolesUnder, ON_WINDOWS, PROBE, read, step, until } from './console-probe.ts';

const childProcess = createRequire(import.meta.url)('node:child_process') as {
  spawn: (...args: unknown[]) => ChildProcess;
};
const realSpawn = childProcess.spawn;

/** The stand-in: three console programs started with no console or window flag. */
const STAND_IN = `
const { spawn } = require('node:child_process');
for (let i = 0; i < 3; i++) {
  spawn('cmd.exe', ['/d', '/c', 'ping -n 40 127.0.0.1 >NUL'], { stdio: 'ignore' });
}
console.log('STAND-IN READY');
// Everything it started ends by itself: no test kills a process by its number.
setTimeout(() => process.exit(0), Number(process.argv[2] ?? 45000));
`;

/** The roots this file started, killed through their handle; the rest ends by itself. */
const started: Array<{ kill: () => unknown }> = [];
const dirs: string[] = [];

afterEach(() => {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
  for (const root of started.splice(0)) root.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'nodal-console-probe-'));
  dirs.push(d);
  writeFileSync(join(d, 'stand-in.cjs'), STAND_IN);
  return d;
}

describe.runIf(PROBE && !ON_WINDOWS)('console probe declared off Windows', () => {
  it('fails: NODAL_CONSOLE_PROBE is a Windows measurement', () => {
    throw new Error('NODAL_CONSOLE_PROBE=1 on a system that is not Windows');
  });
});

describe.runIf(PROBE && ON_WINDOWS)(
  'a service started to outlive its launcher gives no program a console of its own (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    it('the embedded Postgres started detached: what it starts shares one hidden console', async () => {
      const dir = scratch();
      const postgres = (await importEmbeddedPostgresBinaries())?.postgres;
      expect(typeof postgres).toBe('string');
      // Under the detached start, at the spawn the package makes: what the
      // start does to the options is applied as it is, and the stand-in runs
      // in place of the postmaster with exactly those options.
      let standIn: ChildProcess | undefined;
      // Only the postgres spawn is replaced: every other spawn (the readings'
      // PowerShell among them) goes through untouched.
      childProcess.spawn = (...args: unknown[]) => {
        if (args[0] !== postgres) return realSpawn(...args);
        const options = (Array.isArray(args[1]) ? args[2] : args[1]) as Record<string, unknown>;
        standIn = realSpawn(process.execPath, [join(dir, 'stand-in.cjs')], options);
        return standIn;
      };
      syncBuiltinESMExports();
      step('postgres path: reading before');
      const before = await read();
      step('postgres path: read before');
      const arm = await armDetachedPostgresSpawn();
      // The package's own call (embedded-postgres dist/index.js `start`).
      childProcess.spawn(postgres, ['-D', join(dir, 'data'), '-p', '5999'], {
        env: { ...process.env },
      });
      expect(arm.matched()).toBe(true);
      if (standIn?.pid === undefined) throw new Error('the stand-in did not start');
      started.push(standIn);
      step(`postgres path: stand-in started, pid ${standIn.pid}`);
      let out = '';
      standIn.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      await until('the stand-in says it is ready', () => out.includes('STAND-IN READY'), 20_000);
      step('postgres path: stand-in ready');
      await new Promise((r) => setTimeout(r, 2_000));
      const seen = consolesUnder(before, await read(), standIn.pid);
      step('postgres path: read');
      console.log(`[console probe] postgres path: ${JSON.stringify(seen)}`);
      expect(seen.consoles).toEqual([]);
      expect(seen.newWindows).toEqual([]);
    }, 180_000);

    it('the runner and the web started detached: what they start shares one hidden console, and their output reaches their log', async () => {
      const dir = scratch();
      const log = join(dir, 'service.log');
      writeFileSync(log, '--- header ---\n');
      // A `.cmd` launcher, as the dev layout's `tsx.CMD` / `next.CMD`.
      const shim = join(dir, 'service.cmd');
      writeFileSync(shim, `@"${process.execPath}" "${join(dir, 'stand-in.cjs')}" %*\r\n`);
      const before = await read();
      // The options `spawnRunner` / `spawnWeb` give a detached service.
      const child = execa(shim, [], {
        ...spawnWiring(log, true),
        windowsHide: true,
        reject: false,
        shell: true,
      });
      child.unref();
      if (child.pid === undefined) throw new Error('the service did not start');
      started.push(child);
      step(`runner/web path: started, pid ${child.pid}`);
      await until(
        'the service is running',
        () => readFileSync(log, 'utf8').includes('STAND-IN READY'),
        15_000,
      ).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2_000));
      const seen = consolesUnder(before, await read(), child.pid);
      const logged = readFileSync(log, 'utf8');
      console.log(
        `[console probe] runner/web path: ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
      );
      expect(seen.consoles).toEqual([]);
      expect(seen.newWindows).toEqual([]);
      expect(logged).toContain('STAND-IN READY');
    }, 180_000);

    // AN EXPERIMENT, not product code: the form proposed for #1263, measured
    // before anything is changed. A launcher starts `cmd.exe` hidden and NOT
    // detached (libuv adds CREATE_NO_WINDOW: cmd gets a console of its own,
    // with no window), cmd starts the service, which inherits that console, and
    // the launcher exits. libuv's job kills cmd with the launcher; the service,
    // which libuv never put in its job, must live on.
    it('EXPERIMENT: a hidden console started through cmd.exe outlives the launcher, gives no program a console, and the output reaches the log', async () => {
      const dir = scratch();
      const log = join(dir, 'service.log');
      writeFileSync(log, '--- header ---\n');
      const launcher = join(dir, 'launcher.cjs');
      writeFileSync(
        launcher,
        `const { spawn } = require('node:child_process');
const line = '""' + process.execPath + '" "' + ${JSON.stringify(join(dir, 'stand-in.cjs'))} + '" 15000 >> "' + ${JSON.stringify(log)} + '" 2>&1"';
const c = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true });
console.log('CMD ' + c.pid);
setTimeout(() => process.exit(0), 3000);
`,
      );
      const before = await read();
      const run = await execa(process.execPath, [launcher], { reject: false, timeout: 30_000 });
      const cmdPid = Number(/CMD (\d+)/.exec(String(run.stdout))?.[1]);
      step(`experiment: launcher exited (${String(run.exitCode)}), cmd was pid ${cmdPid}`);
      expect(run.exitCode).toBe(0);
      expect(Number.isInteger(cmdPid)).toBe(true);
      await until(
        'the service writes to its log',
        () => readFileSync(log, 'utf8').includes('STAND-IN READY'),
        15_000,
      ).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2_000));
      const after = await read();
      const cmdAlive = after.procs.some(
        (p) => p.pid === cmdPid && p.name.toLowerCase() === 'cmd.exe',
      );
      const services = after.procs.filter(
        (p) => p.ppid === cmdPid && p.name.toLowerCase() === 'node.exe',
      );
      const seen = services.map((s) => consolesUnder(before, after, s.pid));
      const logged = readFileSync(log, 'utf8');
      console.log(
        `[console probe] experiment: cmd alive ${String(cmdAlive)}, services ${JSON.stringify(
          services,
        )}, ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
      );
      expect(services).toHaveLength(1);
      expect(seen[0]!.consoles).toEqual([]);
      expect(seen[0]!.newWindows).toEqual([]);
      expect(logged).toContain('STAND-IN READY');
      // The service ends by itself (15 s): its folder is removed once it is gone.
      const service = services[0]!.pid;
      for (let i = 0; i < 40; i++) {
        if (!(await read()).procs.some((p) => p.pid === service)) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }, 180_000);
  },
);

// A MEASUREMENT, not a verdict: the clusters the TEST KIT starts
// (`packages/test-kit/src/real-postgres.ts`) go through the package's own
// spawns of initdb and postgres, not through Nodal's start. Run from a parent
// WITH a console (a test worker started from a terminal) and from one WITHOUT
// (a worker started by a tool that gives it none): how many consoles and
// windows each spawn makes. Both spawns are replaced by stand-ins that keep
// the package's options as they are (the real postgres does not start on this
// administrator runner, #1260); every other spawn goes through untouched.

const INITDB_STAND_IN = `
const { spawn } = require('node:child_process');
for (let i = 0; i < 3; i++) {
  spawn('cmd.exe', ['/d', '/c', 'ping -n 12 127.0.0.1 >NUL'], { stdio: 'ignore' });
}
setTimeout(() => process.exit(0), 10000);
`;
const POSTGRES_STAND_IN = `
const { spawn } = require('node:child_process');
for (let i = 0; i < 3; i++) {
  spawn('cmd.exe', ['/d', '/c', 'ping -n 30 127.0.0.1 >NUL'], { stdio: 'ignore' });
}
process.stderr.write('database system is ready to accept connections\\n');
setTimeout(() => process.exit(0), 25000);
`;
const KIT_PARENT = `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const [status, dir, kitUrl, moduleUrl] = process.argv.slice(2);
const say = (line) => appendFileSync(status, line + '\\n');
try {
  const cp = createRequire(import.meta.url)('node:child_process');
  const real = cp.spawn;
  const { importEmbeddedPostgresBinaries } = await import(moduleUrl);
  const bins = await importEmbeddedPostgresBinaries();
  cp.spawn = (...args) => {
    const which = args[0] === bins.postgres ? 'POSTGRES' : args[0] === bins.initdb ? 'INITDB' : null;
    if (which === null) return real(...args);
    const options = (Array.isArray(args[1]) ? args[2] : args[1]) ?? {};
    const c = real(process.execPath, [join(dir, which.toLowerCase() + '-stand-in.cjs')], options);
    say(which + ' ' + c.pid + ' ' + JSON.stringify({ windowsHide: options.windowsHide, detached: options.detached, stdio: options.stdio }));
    return c;
  };
  syncBuiltinESMExports();
  say('ARMED ' + process.pid);
  const { startOwnRealPostgres } = await import(kitUrl);
  await startOwnRealPostgres().then(
    () => say('ENDED started'),
    (e) => say('ENDED ' + String(e && e.message).slice(0, 300)),
  );
} catch (e) {
  say('ERROR ' + String(e && e.stack));
}
`;

describe.runIf(PROBE && ON_WINDOWS)(
  'MEASUREMENT: a cluster started by the test kit, from a parent with and without a console (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    for (const parent of ['with a console', 'without a console'] as const) {
      it(`real-postgres.ts as it is, parent ${parent}`, async () => {
        const dir = scratch();
        writeFileSync(join(dir, 'initdb-stand-in.cjs'), INITDB_STAND_IN);
        writeFileSync(join(dir, 'postgres-stand-in.cjs'), POSTGRES_STAND_IN);
        const script = join(dir, 'kit-parent.mts');
        writeFileSync(script, KIT_PARENT);
        const status = join(dir, 'status.txt');
        writeFileSync(status, '');
        const here = dirname(fileURLToPath(import.meta.url));
        const kitUrl = pathToFileURL(
          join(here, '..', '..', '..', '..', 'packages', 'test-kit', 'src', 'real-postgres.ts'),
        ).href;
        const moduleUrl = pathToFileURL(
          join(here, '..', 'lib', 'embedded-postgres-module.ts'),
        ).href;
        const before = await read();
        const child = realSpawn(
          process.execPath,
          ['--import', 'tsx', script, status, dir, kitUrl, moduleUrl],
          parent === 'with a console'
            ? { cwd: join(here, '..', '..'), windowsHide: true, stdio: 'ignore' }
            : { cwd: join(here, '..', '..'), detached: true, stdio: 'ignore' },
        );
        started.push(child);
        const results: string[] = [];
        for (const which of ['INITDB', 'POSTGRES'] as const) {
          const pattern = new RegExp(`${which} (\\d+) (.*)`);
          await until(
            `the kit's ${which.toLowerCase()} spawn`,
            () =>
              pattern.test(readFileSync(status, 'utf8')) ||
              /ERROR|ENDED/.test(readFileSync(status, 'utf8')),
            120_000,
          ).catch(() => undefined);
          const m = pattern.exec(readFileSync(status, 'utf8'));
          if (m === null) {
            results.push(
              `${which}: never spawned; the parent said ${JSON.stringify(readFileSync(status, 'utf8').slice(0, 1500))}`,
            );
            continue;
          }
          await new Promise((r) => setTimeout(r, 3_000));
          const seen = consolesUnder(before, await read(), Number(m[1]));
          results.push(
            `${which}: options ${m[2]}, consoles ${JSON.stringify(seen.consoles)}, ` +
              `new windows ${JSON.stringify(seen.newWindows)}, tree ${JSON.stringify(seen.tree)}, ${seen.desktop}`,
          );
        }
        console.log(`[console probe] test kit, parent ${parent}: ${results.join(' || ')}`);
        expect(results).toHaveLength(2);
        // The stand-ins end by themselves (25 s at most).
        await new Promise((r) => setTimeout(r, 26_000));
      }, 300_000);
    }
  },
);
