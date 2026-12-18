// up-refuses-taken-port.test.ts — the REAL `nodal-agents up`, run until it
// refuses a port, in a temporary install: what it says, what it refuses, in
// which order, and that it started nothing.
//
// `up` (`src/index.ts up`, through tsx) runs in a child process with a
// temporary NODALAI_HOME and a temporary user profile (the per-user instance
// registry lives under it), on ports given by the test kit, never the local
// install's. Another program, this test, holds `[::1]` of some of the
// install's ports before `up` starts. Each case ends at `up`'s refusal, which
// comes before any service is started. What is asserted is read from the
// outside, after `up` has exited, in one value (`whatUpLeft`): the exit code
// and output, and every trace `up` leaves when it starts a service —
//   - in the install folder: the database's data folder (initdb's files, the
//     postmaster's lock file), the log folder (runner.log and web.log, which
//     each start opens with its header, the database's log folder, the
//     launcher's diary), the pid folder (the record of started services), and
//     config.json read back (a rotated port, a minted database password);
//   - on the machine: 127.0.0.1 and [::1] of the three ports, which must
//     accept no connection, and the processes `up` started, which must all be
//     gone (read where this machine lets a test read them: the environment
//     of every process, which carries this install's folder; or, where that
//     cannot be read, the process table, by descent from `up`'s pid, counting
//     only processes created at or after a witness this test starts just
//     before `up`, on the table's own clock: Windows keeps a dead parent's
//     number in its children's rows and reuses numbers, so descent by number
//     alone would take, and stop, an older program of the machine; on a
//     machine that offers neither, or whose table does not list the witness,
//     the case fails and says so).
// Not observed: the per-user registry entry and the start lock, which open the
// install and are not a service start; and a process that started and ended
// before `up` exited without writing in the install folder (each service
// start writes there first today), or, where processes are read by their
// environment, one started without this install's folder in it; where they
// are read from the table, a program created after the witness under a
// process that took up the number of `up` (or of one of its descendants)
// once it ended is read, and stopped, as one of `up`'s.
//
// Skipped on a measured answer only: a machine without an IPv6 loopback
// (`ipv6LoopbackNotice`, the product's own measure, the reason in the title).
//
// The composition this proves, on each system the CI runs: `up` refuses a
// stranger on an address the port must be free on (the sweep on Windows, the
// plan elsewhere), says the stranger it does not refuse before that refusal
// (the plan; on Windows the sweep's refusal comes first and the plan is not
// reached), and refuses nothing else. Not proven here: that the plan reads
// the ports after our own orphans are stopped (no orphan of ours is made).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { installedPorts, pickFreePort, watchProcess } from '@nodal-agents/test-kit';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import { answerStrangers, portConflictRefusal } from '../lib/ports.ts';
import { processSnapshotWin } from '../lib/processes.ts';
import { descendantsStartedAfter } from './descendants-started-after.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'nodal-up-refuses-'));
const WIN = process.platform === 'win32';
/** Where the processes `up` may leave are read: every process's environment, or the table. */
const BY_ENVIRON = existsSync('/proc/self/environ');
/** The pid `up` can name for this test's listeners: netstat gives it on Windows only. */
const OUR_PID = WIN ? process.pid : null;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Null when this machine has an IPv6 loopback; otherwise the measured reason. */
const V6_ABSENT = await ipv6LoopbackNotice();

interface Install {
  home: string;
  configFile: string;
  /** config.json as this test wrote it. */
  config: Record<string, unknown>;
  ports: { web: number; runner: number; postgres: number };
}

async function newInstall(name: string): Promise<Install> {
  const home = join(root, name);
  mkdirSync(join(home, 'user'), { recursive: true });
  const taken: number[] = [...installedPorts()];
  const draw = async (): Promise<number> => {
    const port = await pickFreePort(taken);
    taken.push(port);
    return port;
  };
  const ports = { web: await draw(), runner: await draw(), postgres: await draw() };
  const configFile = join(home, 'config.json');
  const config = {
    ports,
    workerSecret: randomBytes(32).toString('hex'),
    serverActionsKey: randomBytes(32).toString('base64'),
    authSecret: randomBytes(32).toString('base64'),
    bind: 'loopback',
  };
  writeFileSync(configFile, JSON.stringify(config));
  return { home, configFile, config, ports };
}

/** This test, as another program: listening on `[::1]` of `port`, and on nothing else. */
async function holdV6(port: number): Promise<() => Promise<void>> {
  const server: Server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '::1', port, ipv6Only: true }, () => resolve());
  });
  return () => new Promise<void>((r) => server.close(() => r()));
}

/** What a run of `up` gives the reading of what it left. */
interface UpRun {
  pid: number;
  exitCode: number | null;
  output: string;
  /**
   * Where processes are read from the table: a process this test started
   * just before `up`, alive until that reading, whose creation in the same
   * table is the floor. Null where processes are read by their environment.
   */
  witness: ChildProcess | null;
}

/** Run `nodal-agents up` on this install until it exits. */
async function runUp(install: Install): Promise<UpRun> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = install.home;
  env['USERPROFILE'] = join(install.home, 'user');
  env['HOME'] = join(install.home, 'user');
  const witness = BY_ENVIRON
    ? null
    : spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'up'], {
    cwd: cliDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr.on('data', (b: Buffer) => (output += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  // A refusal takes seconds. An `up` that has not exited after a minute is
  // stopped through its handle and the case fails with what it printed, well
  // inside the case's own budget and the CI step's.
  const timer = setTimeout(() => {
    output += '\n[test] `up` had not exited after 60 s: stopped.\n';
    child.kill('SIGKILL');
  }, 60_000);
  try {
    const exitCode = await exited;
    // Colours are on in CI (chalk reads the CI's variables): compare the text.
    return {
      pid: child.pid ?? 0,
      exitCode,
      output: output.replace(/\x1b\[[0-9;]*m/g, ''),
      witness,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Every file under `dir`, relative to it, sorted; none when it does not exist. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map(
      (e) =>
        relative(dir, join(e.parentPath, e.name)).split('\\').join('/') +
        (e.isDirectory() ? '/' : ''),
    )
    .sort();
}

/** Does anything accept a connection on `host:port`? */
function accepts(host: string, port: number): Promise<boolean | 'no answer'> {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      done('no answer');
    }, 10_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      done(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/**
 * The processes still alive that `up` (pid `upPid`) started for this install,
 * read where this machine lets a test read them. Throws when it offers no way:
 * a case that cannot see them must not say there are none.
 */
async function processesLeft(install: Install, run: UpRun): Promise<number[]> {
  // Every process `up` starts inherits its environment, which names this
  // install's folder (and the services get it again from env.ts).
  if (BY_ENVIRON) {
    const mark = `NODALAI_HOME=${install.home}`;
    const found: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let environ: string;
      try {
        environ = readFileSync(`/proc/${entry}/environ`, 'utf-8');
      } catch {
        continue; // ended meanwhile, or not ours to read
      }
      if (environ.split('\0').includes(mark)) found.push(Number(entry));
    }
    return found.sort((a, b) => a - b);
  }
  // Otherwise the process table: an orphan keeps its parent's pid there, and
  // so does a stranger whose dead parent had the same number. Only what was
  // created at or after the witness counts.
  const table = await processSnapshotWin();
  if (!table.has(process.pid)) {
    throw new Error(
      'this machine gives this test no way to see the processes `up` may have left: ' +
        'no /proc environment to read, and no process table that lists this test itself',
    );
  }
  const witness = run.witness?.pid === undefined ? undefined : table.get(run.witness.pid);
  if (witness === undefined || witness.ppid !== process.pid) {
    throw new Error(
      'the witness this test started before `up` is not in the process table as its child: ' +
        'no floor to tell the processes `up` started from older ones',
    );
  }
  return descendantsStartedAfter(table, run.pid, witness.startedAt)
    .map((p) => p.pid)
    .sort((a, b) => a - b);
}

/**
 * What `up` left once it exited: every trace it leaves when it starts a
 * service (see the header). A refusal before any start leaves none of them.
 */
async function whatUpLeft(
  install: Install,
  run: UpRun,
): Promise<{
  pgData: string[];
  logs: string[];
  pids: string[];
  config: unknown;
  listening: string[];
  processes: number[];
}> {
  const listening: string[] = [];
  for (const [name, port] of Object.entries(install.ports)) {
    for (const host of ['127.0.0.1', '::1']) {
      const answer = await accepts(host, port);
      if (answer !== false)
        listening.push(`${name} ${host}${answer === true ? '' : ` (${answer})`}`);
    }
  }
  let processes: number[];
  try {
    processes = await processesLeft(install, run);
  } finally {
    run.witness?.kill('SIGKILL');
  }
  // Stopped through a watch opened on each pid just read (#841: never by the
  // bare number), so a case leaves nothing behind, whatever `up` did.
  for (const pid of processes) {
    const watch = await watchProcess(pid);
    try {
      watch.kill('SIGKILL');
    } finally {
      watch.release();
    }
  }
  return {
    pgData: filesUnder(join(install.home, 'pg-data')),
    logs: filesUnder(join(install.home, 'logs')),
    pids: filesUnder(join(install.home, 'pids')),
    config: JSON.parse(readFileSync(install.configFile, 'utf-8')) as unknown,
    listening,
    processes,
  };
}

/** A refusal before any start: nothing of a service anywhere. */
function nothingLeft(install: Install): Awaited<ReturnType<typeof whatUpLeft>> {
  return { pgData: [], logs: [], pids: [], config: install.config, listening: [], processes: [] };
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe.skipIf(V6_ABSENT !== null)(
  `the real \`up\`, until its refusal${V6_ABSENT === null ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it('[::1] of the web port held by another program: `up` refuses it by name, exits 1, and starts nothing', async () => {
      const install = await newInstall('web-held');
      const release = await holdV6(install.ports.web);
      let run: Awaited<ReturnType<typeof runUp>>;
      try {
        run = await runUp(install);
      } finally {
        await release();
      }
      const refusal = portConflictRefusal(
        [{ port: install.ports.web, address: '[::1]', pid: OUR_PID }],
        install.configFile,
      );
      expect(
        {
          exitCode: run.exitCode,
          refused: count(run.output, `Error: ${refusal}`),
          ...(await whatUpLeft(install, run)),
        },
        run.output,
      ).toEqual({ exitCode: 1, refused: 1, ...nothingLeft(install) });
    }, 120_000);

    it('[::1] of the database port and of the web port held: the database one is said and not refused, the web one refused, in that order, once each', async () => {
      const install = await newInstall('database-and-web-held');
      const releaseDb = await holdV6(install.ports.postgres);
      const releaseWeb = await holdV6(install.ports.web);
      let run: Awaited<ReturnType<typeof runUp>>;
      try {
        run = await runUp(install);
      } finally {
        await releaseWeb();
        await releaseDb();
      }
      // The refusal names the web port only: the database's [::1] is not an
      // address that port must be free on.
      const refusal = `Error: ${portConflictRefusal(
        [{ port: install.ports.web, address: '[::1]', pid: OUR_PID }],
        install.configFile,
      )}`;
      let notice = '';
      answerStrangers(
        {
          refused: [],
          seen: [{ name: 'postgres', port: install.ports.postgres, address: '[::1]', pid: null }],
        },
        install.configFile,
        (text) => (notice = text),
      );
      expect(
        {
          exitCode: run.exitCode,
          refused: count(run.output, refusal),
          said: count(run.output, notice),
          saidBeforeRefused:
            run.output.indexOf(notice) > -1 &&
            run.output.indexOf(notice) < run.output.indexOf(refusal),
          ...(await whatUpLeft(install, run)),
        },
        run.output,
      ).toEqual({
        exitCode: 1,
        refused: 1,
        // On Windows the sweep (netstat) refuses before the plan, which says
        // what it sees, is reached.
        said: WIN ? 0 : 1,
        saidBeforeRefused: !WIN,
        ...nothingLeft(install),
      });
    }, 120_000);
  },
);
