// console-window-windows.test.ts — nothing Nodal starts gives a program a
// console of its own, so nothing opens a window on the desktop (#1274).
//
// On Windows a console program started by a process that has no console gets a
// NEW console, and a new console has a window. A process spawned by Node with
// `detached: true` has no console (libuv adds DETACHED_PROCESS), so every
// console program it started opened a window: the runner's and the web's under
// `up --detach`, and everything under the foreground `up` that `update` started
// detached.
//
// Measured here, from the process table and the desktop of the machine that
// runs it (console-probe.ts), for the three ways Nodal starts something that
// outlives its launcher:
//
//   · `startOutliving` (the runner and the web of `up --detach`), from a
//     launcher that then exits, as `up --detach` does: the service lives on,
//     the cmd.exe that started it does not, its arguments arrive as written
//     (paths with a space, `&`, `%`, `^`, `!` and parentheses), and its output
//     reaches its log; directly and through a `.cmd` launcher (the dev layout's
//     `tsx.CMD` / `next.CMD`);
//   · the restart of `update` (`restartAfterUpdate`): a stand-in foreground
//     `up` found on PATH, started by `startOutliving` from a stand-in
//     `update` that then exits;
//   · Postgres, started by `pg_ctl` through `launch` (postgres-launch.ts), with
//     a stand-in pg_ctl that starts its server through cmd.exe as pg_ctl does.
//
// Each service is a stand-in, not Nodal's: it starts three console programs
// with no console or window flag, as a server starts its workers, and ends by
// itself. No test kills a process by its number.
//
// This file OPENS WINDOWS on the machine that runs it while the defect is there.
// It runs only where a CI job declares it (`NODAL_CONSOLE_PROBE=1`), never on a
// developer machine.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { launch } from '../lib/postgres-launch.ts';
import {
  consolesUnder,
  ON_WINDOWS,
  PROBE,
  read,
  step,
  until,
  type Reading,
} from './console-probe.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(HERE, '..', '..');
const OUTLIVING_URL = pathToFileURL(join(HERE, '..', 'lib', 'outliving.ts')).href;
const PROCESSES_URL = pathToFileURL(join(HERE, '..', 'lib', 'processes.ts')).href;
const UPDATE_URL = pathToFileURL(join(HERE, '..', 'commands', 'update.ts')).href;

/** A folder name holding every character cmd.exe gives a meaning to outside quotes. */
const AWKWARD = 'nodal probe & 100% ^x !y (z)';
/** An argument holding the same, and a variable name between percent signs. */
const AWKWARD_ARG = 'a&b %PATH% ^c !d (e) f';

/** The stand-in service: three console programs, its argv, then its own end. */
const SERVICE = `
const { spawn } = require('node:child_process');
for (let i = 0; i < 3; i++) {
  spawn('cmd.exe', ['/d', '/c', 'ping -n 30 127.0.0.1 >NUL'], { stdio: 'ignore' });
}
console.log('SERVICE READY ' + JSON.stringify(process.argv.slice(2)));
setTimeout(() => process.exit(0), 25000);
`;

/**
 * The stand-in launcher, run as \`node --import tsx\`: it starts the service
 * through \`startOutliving\`, reads its pid as \`up\` does, says both, and exits.
 */
const LAUNCHER = `
import { appendFileSync } from 'node:fs';
const env = process.env;
const say = (line) => appendFileSync(env.NODAL_PROBE_STATUS, line + '\\n');
try {
  const expected = JSON.parse(env.NODAL_PROBE_EXPECT_ARGV ?? 'null');
  if (expected !== null && JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) {
    throw new Error('launcher argv ' + JSON.stringify(process.argv.slice(2)));
  }
  const { startOutliving } = await import(env.NODAL_PROBE_OUTLIVING_URL);
  const { outlivingServicePids } = await import(env.NODAL_PROBE_PROCESSES_URL);
  const child = startOutliving({
    file: env.NODAL_PROBE_FILE,
    args: JSON.parse(env.NODAL_PROBE_ARGS),
    cwd: env.NODAL_PROBE_CWD,
    env: { ...process.env },
    logFile: env.NODAL_PROBE_LOG,
  });
  say('CMD ' + child.pid);
  const pids = await outlivingServicePids([{ service: 'runner', child }]);
  say('SERVICE ' + pids.get('runner'));
  process.exit(0);
} catch (e) {
  say('ERROR ' + String(e && e.stack));
  process.exit(1);
}
`;

/**
 * The stand-in foreground `up`: it says it runs, starts the service in its
 * own console (what the real `up` starts is hidden by libuv, a matter of
 * `up`, not of how `update` starts it), and ends with it.
 */
const UP_STAND_IN = `
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.NODAL_PROBE_STATUS, 'UP ' + process.pid + '\\n');
console.log('UP READY ' + JSON.stringify(process.argv.slice(2)));
const service = spawn(process.execPath, [process.env.NODAL_PROBE_SERVICE], { stdio: 'inherit' });
service.on('exit', () => process.exit(0));
`;

/** The stand-in `update`, run as \`node --import tsx\`: its restart, then its own end. */
const UPDATE_LAUNCHER = `
import { appendFileSync } from 'node:fs';
const { restartAfterUpdate, UPDATE_UP_LOG } = await import(process.env.NODAL_PROBE_UPDATE_URL);
const failure = await restartAfterUpdate();
appendFileSync(process.env.NODAL_PROBE_STATUS, 'RESTART ' + JSON.stringify({ failure, log: UPDATE_UP_LOG }) + '\\n');
process.exit(failure === null ? 0 : 1);
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'nodal-console-probe-'));
  dirs.push(root);
  const d = join(root, AWKWARD);
  mkdirSync(d);
  writeFileSync(join(d, 'service.cjs'), SERVICE);
  writeFileSync(join(d, 'launcher.mjs'), LAUNCHER);
  // A `.cmd` launcher as npm writes them: its own folder through `%~dp0`.
  writeFileSync(join(d, 'service.cmd'), `@"${process.execPath}" "%~dp0service.cjs" %*\r\n`);
  writeFileSync(join(d, 'service.log'), '--- header ---\n');
  writeFileSync(join(d, 'status.txt'), '');
  return d;
}

function launcherEnv(d: string, file: string, args: readonly string[]): Record<string, string> {
  return {
    NODAL_PROBE_STATUS: join(d, 'status.txt'),
    NODAL_PROBE_OUTLIVING_URL: OUTLIVING_URL,
    NODAL_PROBE_PROCESSES_URL: PROCESSES_URL,
    NODAL_PROBE_FILE: file,
    NODAL_PROBE_ARGS: JSON.stringify(args),
    NODAL_PROBE_CWD: d,
    NODAL_PROBE_LOG: join(d, 'service.log'),
    // processes.ts reads the Nodal home at import: a scratch one.
    NODALAI_HOME: join(d, '..', 'home'),
  };
}

/** After the launcher has exited: what the start left on the machine. */
async function afterLaunch(d: string, before: Reading, expectedArgs: readonly string[]) {
  const status = readFileSync(join(d, 'status.txt'), 'utf8');
  step(`status: ${JSON.stringify(status)}`);
  const cmd = Number(/CMD (\d+)/.exec(status)?.[1]);
  const service = Number(/SERVICE (\d+)/.exec(status)?.[1]);
  expect(status).not.toContain('ERROR');
  expect(Number.isInteger(service) && service > 0).toBe(true);
  await until(
    'the service writes to its log',
    () => readFileSync(join(d, 'service.log'), 'utf8').includes('SERVICE READY'),
    20_000,
  ).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 2_000));
  const after = await read();
  const seen = consolesUnder(before, after, service);
  const logged = readFileSync(join(d, 'service.log'), 'utf8');
  const serviceRow = after.procs.find((p) => p.pid === service);
  step(
    `cmd ${cmd} alive ${String(after.procs.some((p) => p.pid === cmd))}, service ${JSON.stringify(
      serviceRow,
    )}, ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
  );
  // The service outlived its launcher, and cmd.exe ended with the launcher.
  expect(serviceRow?.name.toLowerCase()).toBe('node.exe');
  expect(after.procs.some((p) => p.pid === cmd && p.name.toLowerCase() === 'cmd.exe')).toBe(false);
  // Nothing under it has a console of its own, and no console window appeared.
  expect(seen.consoles).toEqual([]);
  expect(seen.newWindows).toEqual([]);
  // Its arguments arrived as written, and its output reached its log.
  expect(logged).toContain(`SERVICE READY ${JSON.stringify(expectedArgs)}`);
  // The service ends by itself: wait for it, so its folder can be removed.
  for (let i = 0; i < 40; i++) {
    if (!(await read()).procs.some((p) => p.pid === service)) break;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

describe.runIf(PROBE && !ON_WINDOWS)('console probe declared off Windows', () => {
  it('fails: NODAL_CONSOLE_PROBE is a Windows measurement', () => {
    throw new Error('NODAL_CONSOLE_PROBE=1 on a system that is not Windows');
  });
});

describe.runIf(PROBE && ON_WINDOWS)(
  'what Nodal starts to outlive its launcher gives no program a console of its own (#1274) @cap:installer-et-demarrer/moteur',
  () => {
    for (const via of ['node', 'a .cmd launcher'] as const) {
      it(`startOutliving through ${via}: the service outlives its launcher, with no console, its arguments as written`, async () => {
        const d = scratch();
        const file = via === 'node' ? process.execPath : join(d, 'service.cmd');
        const args =
          via === 'node' ? [join(d, 'service.cjs'), AWKWARD_ARG, 'plain'] : [AWKWARD_ARG, 'plain'];
        const before = await read();
        const run = await execa(process.execPath, ['--import', 'tsx', join(d, 'launcher.mjs')], {
          cwd: CLI_ROOT,
          env: launcherEnv(d, file, args),
          windowsHide: true,
          reject: false,
          timeout: 90_000,
        });
        step(`${via}: launcher exited ${String(run.exitCode)}; ${run.stderr.slice(0, 2000)}`);
        expect(run.exitCode).toBe(0);
        await afterLaunch(d, before, [AWKWARD_ARG, 'plain']);
      }, 180_000);
    }

    it('the restart of update: the foreground up found on PATH outlives update, with no console, its output in its log', async () => {
      const d = scratch();
      // The stand-in `nodal-agents` on PATH, a `.cmd` that names its own
      // folder through `%~dp0`, as npm writes them. It runs a stand-in
      // foreground `up`, which starts the service and stays until it ends.
      const bin = join(d, '..', 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'up.cjs'), UP_STAND_IN);
      writeFileSync(join(bin, 'nodal-agents.cmd'), `@"${process.execPath}" "%~dp0up.cjs" %*\r\n`);
      writeFileSync(join(bin, 'update.mjs'), UPDATE_LAUNCHER);
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      const home = join(d, '..', 'home');
      const before = await read();
      const run = await execa(process.execPath, ['--import', 'tsx', join(bin, 'update.mjs')], {
        cwd: CLI_ROOT,
        env: {
          ...launcherEnv(d, process.execPath, []),
          NODAL_PROBE_UPDATE_URL: UPDATE_URL,
          NODAL_PROBE_SERVICE: join(d, 'service.cjs'),
          NODALAI_HOME: home,
          [pathKey]: `${bin};${process.env[pathKey] ?? ''}`,
        },
        windowsHide: true,
        reject: false,
        timeout: 90_000,
      });
      const status = readFileSync(join(d, 'status.txt'), 'utf8');
      step(
        `update: exited ${String(run.exitCode)}; status ${JSON.stringify(status)}; ${run.stderr.slice(0, 2000)}`,
      );
      expect(run.exitCode).toBe(0);
      const restart = JSON.parse(/RESTART (.*)/.exec(status)?.[1] ?? 'null') as {
        failure: string | null;
        log: string;
      } | null;
      expect(restart?.failure).toBeNull();
      await until(
        'the restarted up says it runs',
        () => /UP \d+/.test(readFileSync(join(d, 'status.txt'), 'utf8')),
        20_000,
      ).catch(() => undefined);
      const up = Number(/UP (\d+)/.exec(readFileSync(join(d, 'status.txt'), 'utf8'))?.[1]);
      expect(Number.isInteger(up) && up > 0).toBe(true);
      await until(
        'the service writes to the log of the restarted up',
        () => {
          try {
            return readFileSync(restart!.log, 'utf8').includes('SERVICE READY');
          } catch {
            return false;
          }
        },
        20_000,
      ).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2_000));
      const after = await read();
      const seen = consolesUnder(before, after, up);
      const logged = readFileSync(restart!.log, 'utf8');
      const upRow = after.procs.find((p) => p.pid === up);
      step(
        `update: up ${JSON.stringify(upRow)}, ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
      );
      // The restarted up outlived update, nothing under it has a console of
      // its own, no console window appeared, and what it said reached its log.
      expect(upRow?.name.toLowerCase()).toBe('node.exe');
      expect(seen.consoles).toEqual([]);
      expect(seen.newWindows).toEqual([]);
      expect(logged).toContain('UP READY ["up"]');
      expect(logged).toContain('SERVICE READY []');
      // The stand-in up ends with its service (25 s): wait for it.
      for (let i = 0; i < 40; i++) {
        if (!(await read()).procs.some((p) => p.pid === up)) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }, 180_000);

    it('Postgres through launch: what the server started by pg_ctl starts has no console of its own', async () => {
      const d = scratch();
      // pg_ctl on Windows starts the server through `cmd /C "… >> log 2>&1"`
      // and returns; the server outlives it. The stand-in does the same.
      writeFileSync(
        join(d, 'pg_ctl.cjs'),
        `const { spawn } = require('node:child_process');
const line = '""' + process.execPath + '" "' + ${JSON.stringify(join(d, 'service.cjs'))} + '" < "nul" >> "' + ${JSON.stringify(join(d, 'service.log'))} + '" 2>&1"';
const c = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { stdio: 'ignore', windowsVerbatimArguments: true });
console.log('CMD ' + c.pid);
setTimeout(() => process.exit(0), 3000);
`,
      );
      const before = await read();
      const outcome = await launch({
        file: process.execPath,
        args: [join(d, 'pg_ctl.cjs')],
        cwd: d,
        env: { ...process.env },
        output: { kind: 'pipes' },
        boundMs: 60_000,
      });
      step(`pg_ctl stand-in: ${JSON.stringify(outcome)}`);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.boundReached).toBe(false);
      const cmd = Number(/CMD (\d+)/.exec(outcome.text)?.[1]);
      await until(
        'the server writes to its log',
        () => readFileSync(join(d, 'service.log'), 'utf8').includes('SERVICE READY'),
        20_000,
      ).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2_000));
      const after = await read();
      // The server is the node process whose parent was that cmd.exe.
      const servers = after.procs.filter(
        (p) => p.ppid === cmd && p.name.toLowerCase() === 'node.exe',
      );
      const seen = servers.map((s) => consolesUnder(before, after, s.pid));
      step(`postgres path: servers ${JSON.stringify(servers)}, ${JSON.stringify(seen)}`);
      expect(servers).toHaveLength(1);
      expect(seen[0]!.consoles).toEqual([]);
      expect(seen[0]!.newWindows).toEqual([]);
      const server = servers[0]!.pid;
      for (let i = 0; i < 40; i++) {
        if (!(await read()).procs.some((p) => p.pid === server)) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }, 180_000);
  },
);
