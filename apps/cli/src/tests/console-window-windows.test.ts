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
//   · the restart of `update` (`runDetachedUp`), with a stand-in `up --detach`
//     found on PATH that starts its service through `startOutliving`;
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
import { runDetachedUp } from '../commands/update.ts';
import {
  consolesUnder,
  ON_WINDOWS,
  PROBE,
  read,
  step,
  treeOf,
  until,
  type Reading,
} from './console-probe.ts';

// A probe declared on another system is refused when the file loads, not
// reported as a case: a case that does not run on Windows would be counted
// there as skipped, and the job's `--no-skip` check would refuse every run.
if (PROBE && !ON_WINDOWS) {
  throw new Error(
    'NODAL_CONSOLE_PROBE=1 on a system that is not Windows: it is a Windows measurement',
  );
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(HERE, '..', '..');
const OUTLIVING_URL = pathToFileURL(join(HERE, '..', 'lib', 'outliving.ts')).href;
const PROCESSES_URL = pathToFileURL(join(HERE, '..', 'lib', 'processes.ts')).href;

/** A folder name holding every character cmd.exe gives a meaning to outside quotes. */
const AWKWARD = 'nodal probe & 100% ^x !y (z)';
/** An argument holding the same, and a variable name between percent signs. */
const AWKWARD_ARG = 'a&b %PATH% ^c !d (e) f';

/**
 * The stand-in service: three console programs, its own pid and its argv in
 * its log, then its end. It names ITSELF (`SERVICE PID`): the probe finds it
 * by what it says, never by a parent that may have ended since. It ends when a
 * `stop` file appears in its folder, or after 25 s, and ends what it started
 * through the handles it holds: nothing is stopped by its number.
 */
const SERVICE = `
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const started = [];
for (let i = 0; i < 3; i++) {
  started.push(spawn('ping', ['-n', '30', '127.0.0.1'], { stdio: 'ignore' }));
}
console.log('SERVICE PID ' + process.pid);
console.log('SERVICE READY ' + JSON.stringify(process.argv.slice(2)));
const end = () => {
  for (const c of started) c.kill();
  process.exit(0);
};
setInterval(() => {
  if (existsSync(join(__dirname, 'stop'))) end();
}, 200);
setTimeout(end, 25000);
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

/**
 * The pid the stand-in service wrote in its log about itself, if it has. A log
 * that does not exist means no service declared itself, not an error: this is
 * read in a `finally`, where a throw would replace the case's own failure.
 */
function declaredService(d: string): number | undefined {
  let log: string;
  try {
    log = readFileSync(join(d, 'service.log'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const m = /SERVICE PID (\d+)/.exec(log);
  return m === null ? undefined : Number(m[1]);
}

/**
 * Ends what a case started, whatever its assertions said: the `stop` file
 * asks the service to end itself and what it started (by its handles), then
 * its tree, read now, is waited for, so its folder can be removed. A service
 * that has not started yet sees the file at its first look and ends.
 */
async function stopService(d: string): Promise<void> {
  writeFileSync(join(d, 'stop'), '');
  const service = declaredService(d);
  if (service === undefined) return;
  await treeEnded(await read(), service, 60_000);
}

/**
 * Waits, up to `ms`, for every process of the tree read under `root` in
 * `reading` (the service and everything it started) to end, each known by its
 * pid and its name. Kills nothing. At the bound it fails, naming what is left:
 * the folder those processes work in cannot be removed while they run.
 */
async function treeEnded(reading: Reading, root: number, ms: number): Promise<void> {
  const tree = treeOf(reading.procs, root);
  // Watched by identity, number AND creation tick: a number given to another
  // process since is not one of ours still running.
  const watched = reading.procs
    .filter((p) => tree.has(p.pid))
    .map((p) => ({ pid: p.pid, startedAt: p.startedAt, name: p.name.toLowerCase() }));
  const deadline = Date.now() + ms;
  for (;;) {
    const now = await read();
    const left = watched.filter((w) =>
      now.procs.some((p) => p.pid === w.pid && p.startedAt === w.startedAt),
    );
    if (left.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(
        `the tree under ${root} did not end within ${ms} ms: ${JSON.stringify(left)}`,
      );
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/** After the launcher has exited: what the start left on the machine. */
async function afterLaunch(d: string, before: Reading, expectedArgs: readonly string[]) {
  try {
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
      )} (declared ${String(declaredService(d))}), ${JSON.stringify(seen)}; log: ${JSON.stringify(logged)}`,
    );
    // The pid recorded (outlivingServicePids, as `up` records it) is the
    // service, as the service itself says.
    expect(service).toBe(declaredService(d));
    // The service outlived its launcher, and cmd.exe ended with the launcher.
    expect(serviceRow?.name.toLowerCase()).toBe('node.exe');
    expect(after.procs.some((p) => p.pid === cmd && p.name.toLowerCase() === 'cmd.exe')).toBe(
      false,
    );
    // Nothing under it has a console of its own, and no console window appeared.
    expect(seen.consoles).toEqual([]);
    expect(seen.newWindows).toEqual([]);
    // Its arguments arrived as written, and its output reached its log.
    expect(logged).toContain(`SERVICE READY ${JSON.stringify(expectedArgs)}`);
  } finally {
    await stopService(d);
  }
}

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

    it('the restart of update: `up --detach` on PATH, run to its end, leaves the service with no console', async () => {
      const d = scratch();
      // The stand-in `nodal-agents` on PATH, a `.cmd` that names its own
      // folder through `%~dp0`, as npm writes them. It runs from the CLI's
      // folder, where `tsx` resolves.
      const bin = join(d, '..', 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'launcher.mjs'), LAUNCHER);
      writeFileSync(
        join(bin, 'nodal-agents.cmd'),
        `@cd /d "${CLI_ROOT}"\r\n@"${process.execPath}" --import tsx "%~dp0launcher.mjs" %*\r\n`,
      );
      const saved = { ...process.env };
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      Object.assign(process.env, launcherEnv(d, process.execPath, [join(d, 'service.cjs')]), {
        NODAL_PROBE_EXPECT_ARGV: JSON.stringify(['up', '--detach']),
        [pathKey]: `${bin};${process.env[pathKey] ?? ''}`,
      });
      const before = await read();
      let restart;
      try {
        restart = await runDetachedUp();
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
      step(`update restart exited ${String(restart.exitCode)}, failed ${String(restart.failed)}`);
      expect(restart.failed).toBe(false);
      await afterLaunch(d, before, []);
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
      try {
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
        // The server, as it names itself. The cmd.exe that started it has
        // ended with the stand-in pg_ctl (libuv's job object), so nothing can
        // be proved under its number any more: the parentage rule does not
        // walk from a process that is gone.
        const server = declaredService(d);
        const serverRow = after.procs.find((p) => p.pid === server);
        const seen = server === undefined ? undefined : consolesUnder(before, after, server);
        step(
          `postgres path: cmd ${cmd} alive ${String(after.procs.some((p) => p.pid === cmd))}, ` +
            `server ${JSON.stringify(serverRow)} (declared ${String(server)}), ${JSON.stringify(seen)}`,
        );
        expect(serverRow?.name.toLowerCase()).toBe('node.exe');
        expect(seen?.consoles).toEqual([]);
        expect(seen?.newWindows).toEqual([]);
      } finally {
        await stopService(d);
      }
    }, 180_000);
  },
);
