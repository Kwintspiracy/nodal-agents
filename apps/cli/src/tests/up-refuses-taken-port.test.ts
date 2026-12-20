// up-refuses-taken-port.test.ts — the REAL `nodal-agents up`, run until it
// refuses a port, in a temporary install: what it says, what it refuses, in
// which order, and that once it has exited none of the traces a service start
// leaves is found (what this cannot see is listed under "Not observed").
//
// `up` (`src/index.ts up`, through tsx) runs in a child process with a
// temporary NODALAI_HOME and a temporary user profile (the per-user instance
// registry lives under it), on ports given by the test kit, never the local
// install's. Another program, this test, holds `[::1]` of some of the
// install's ports before `up` starts. Each case ends at `up`'s refusal. Where
// that refusal sits is read in the code, not observed here. `up.ts` can
// refuse a taken address in three places (`startDatabase` the first two,
// `startHoldingTheLock` the late one), with one
// text (`portConflictRefusal`): the Windows sweep (after
// `listenersOnInstallPorts`) and the plan (`answerStrangers` after
// `planInstallPorts`), both before `startEmbeddedPostgres`, `spawnRunner` and
// `spawnWeb`; and a late one, after the start, when a server ended it with
// `LOOPBACK_TWIN_IN_USE` (`conflictSaidByServer`, then
// `portConflictRefusal(late, …)`, `up.ts` l.1187). The late refusal prints the
// same text, once, and exits 1 (read in the code; no test reaches it): if the
// plan stopped seeing an address, the exit code and the refusal asserted here
// might not tell the two apart. The traces would, since the late refusal comes
// after the database and the servers were started. This test observes those
// traces, not the order.
// What is asserted is read from the
// outside, after `up` has exited, in one value (`whatUpLeft`): the exit code
// and output, and the traces a SERVICE START leaves —
//   - files in the install folder: every file and folder under the data
//     folder (initdb's files, the postmaster's lock file), under the log
//     folder (runner.log and web.log, which each start opens with its header,
//     the database's log folder, the launcher's diary) and under the pid
//     folder (the record of started services), and config.json read back (a
//     rotated port, a minted database password);
//   - on the machine: 127.0.0.1 and [::1] of the three ports, which must
//     accept no connection, and the processes `up` started, which must all be
//     gone (`processes-left.ts`: by the environment of every process, which
//     carries this install's folder; or by the Windows process table, by
//     descent from `up`'s pid, counting only what was created at or after a
//     witness this test starts just before `up`; each case's title says
//     which reader ran; on a machine that offers neither, it says the
//     processes are not read, and why, and the rest is asserted: there a regression that leaves a process running,
//     with no file and no listener, leaves it running, neither read nor
//     stopped, and the case stays green).
// The processes read are stopped before the case's verdict, whatever the
// other readings do, each one only through a hold on it once its identity
// was confirmed while held (`stopConfirmed`); those not stopped are in the
// verdict, with why, expected none. When the table cannot place them (the
// witness is not in it as this test's child), nothing is stopped blind: the
// case fails and says that processes of `up` may remain, with `up`'s pid.
//
// What this test starts has one owner (`spawned`): the witness and `up`
// itself are stopped through their handles after each case, on every path:
// an `up` that cannot be launched (the case fails at once, with the error),
// the 60 s stop, an exception in a reading, the case's own time limit (an
// `afterEach` runs after a case that timed out).
//
// Not observed: what `up` does before its first service start (in the code's
// order, above) and which is not one of the traces above: the per-user registry
// entry, the start lock, the folders it creates empty in the install (an empty
// data, log or pid folder created early is not seen), what it places outside
// the install folder on Windows, and the stopping of its own orphans. Nor a
// process that started and ended before `up` exited without writing in the
// install folder (each service start writes there first today); where processes
// are read by their environment, one started without this install's folder in
// it; where they are read from the table, a program created after the witness
// under a process that took up the number of `up` (or of one of its
// descendants) once it ended is read, and stopped, as one of `up`'s; where they
// are read by their environment, a process that ends between its confirmation
// and the signal, and whose number is reused, would receive the signal.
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
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { installedPorts, pickFreePort, watchProcess } from '@nodal-agents/test-kit';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';
import { answerStrangers, portConflictRefusal } from '../lib/ports.ts';
import { processTable } from './process-table-available.ts';
import {
  chooseProcessReader,
  descendantsStartedAfter,
  stopConfirmed,
  type ReadProcess,
  type StopResult,
} from './processes-left.ts';
import { readTableUntilAnswered } from './table-question.ts';

// The process table is read through readTableUntilAnswered (#1330): asked again
// while it does not answer, within QT = TABLE_QUESTIONS_BUDGET_MS (60 s, pinned
// in table-question.test.ts). A case reads it twice at most (`processesLeft`,
// then `stopConfirmed`'s one reading again): what it had, plus 2 x QT, written
// as a number.

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'nodal-up-refuses-'));
const WIN = process.platform === 'win32';
/** How the processes `up` may leave are read on this machine (`processes-left.ts`). */
const READER = chooseProcessReader({
  procEnviron: existsSync('/proc/self/environ'),
  processTable,
});
/**
 * Which reader ran, in each case's own title: a passing case prints its title
 * and not its group's, so this is where a log says whether the processes were
 * read, and how.
 */
const READER_SAID =
  READER.kind === 'none'
    ? ` [processes not read: ${READER.reason}]`
    : ` [processes read from ${READER.kind === 'table' ? 'the process table' : 'their /proc environment'}]`;
/** The pid `up` can name for this test's listeners: netstat gives it on Windows only. */
const OUR_PID = WIN ? process.pid : null;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Every process this test starts itself (the witness, `up`): one owner, which
 * stops each through its handle after every case, whatever path the case
 * left by. A process already ended is left alone by `kill`.
 */
const spawned: ChildProcess[] = [];
afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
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
   * table is the floor. Null with any other reader.
   */
  witness: ChildProcess | null;
}

/** Run `nodal-agents up` on this install until it exits. Throws when it cannot be launched. */
async function runUp(install: Install): Promise<UpRun> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = install.home;
  env['USERPROFILE'] = join(install.home, 'user');
  env['HOME'] = join(install.home, 'user');
  const witness =
    READER.kind !== 'table'
      ? null
      : spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
          stdio: 'ignore',
          windowsHide: true,
        });
  if (witness !== null) spawned.push(witness);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'up'], {
    cwd: cliDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  spawned.push(child);
  let output = '';
  child.stdout?.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr?.on('data', (b: Buffer) => (output += b.toString()));
  // A launch that fails emits `error`, and may never emit `exit`.
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', (err) =>
      reject(new Error(`\`up\` could not be launched: ${err.message}`, { cause: err })),
    );
  });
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

/** Every process whose environment carries `mark`, by number. */
function environMarks(pids: readonly number[] | null, mark: string): Map<number, string> {
  const found = new Map<number, string>();
  const entries = pids === null ? readdirSync('/proc').filter((e) => /^\d+$/.test(e)) : pids;
  for (const entry of entries) {
    let environ: string;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, 'utf-8');
    } catch {
      continue; // ended meanwhile, or not ours to read
    }
    found.set(Number(entry), environ.split('\0').includes(mark) ? mark : 'without the mark');
  }
  return found;
}

/**
 * The Windows process table, read now (asked again while it does not answer):
 * creation tick by number. Throws when it does not list this test.
 */
async function tableTicks(): Promise<Map<number, string>> {
  const table = await readTableUntilAnswered('the table, read again before a stop');
  if (!table.has(process.pid)) {
    throw new Error('the process table read did not list this test itself');
  }
  return new Map([...table].map(([pid, rec]) => [pid, rec.startedAt]));
}

/**
 * The processes still alive that `up` started for this install, each with
 * what identifies it for this machine's reader; none is read without one.
 * Throws when the reading cannot place them: a case that cannot see them must
 * not say there are none, nor stop anything blind.
 */
async function processesLeft(install: Install, run: UpRun): Promise<ReadProcess[]> {
  if (READER.kind === 'none') return [];
  // Every process `up` starts inherits its environment, which names this
  // install's folder (and the services get it again from env.ts).
  if (READER.kind === 'environ') {
    const mark = `NODALAI_HOME=${install.home}`;
    return [...environMarks(null, mark)]
      .filter(([, identity]) => identity === mark)
      .map(([pid, identity]) => ({ pid, identity }))
      .sort((a, b) => a.pid - b.pid);
  }
  // The process table: an orphan keeps its parent's pid there, and so does a
  // stranger whose dead parent had the same number. Only what was created at
  // or after the witness counts.
  const table = await readTableUntilAnswered(
    `the table, after \`up\` (pid ${String(run.pid)}) exited`,
  );
  const witness = run.witness?.pid === undefined ? undefined : table.get(run.witness.pid);
  if (!table.has(process.pid) || witness === undefined || witness.ppid !== process.pid) {
    throw new Error(
      `the processes \`up\` (pid ${run.pid}) started cannot be told from others: ` +
        (table.has(process.pid)
          ? 'the witness this test started just before it is not in the process table as its child'
          : 'the process table read after it exited does not list this test itself') +
        '. Nothing was stopped: processes of `up` may remain.',
    );
  }
  return descendantsStartedAfter(table, run.pid, witness.startedAt)
    .map((p) => ({ pid: p.pid, identity: p.startedAt }))
    .sort((a, b) => a.pid - b.pid);
}

/** Stop what `processesLeft` read, through `stopConfirmed`, with this machine's reader. */
function stopLeft(install: Install, read: readonly ReadProcess[]): Promise<StopResult> {
  const mark = `NODALAI_HOME=${install.home}`;
  return stopConfirmed(read, {
    hold: (pid) => watchProcess(pid),
    reread: async (pids) =>
      READER.kind === 'environ' ? environMarks(pids, mark) : await tableTicks(),
  });
}

/** What `up` left once it exited (see the header). */
interface UpLeft {
  pgData: string[];
  logs: string[];
  pids: string[];
  config: unknown;
  listening: string[];
  /** Absent where this machine offers no reader of processes. */
  processes?: number[];
  /** The processes read and not stopped, with why. Absent with `processes`. */
  notStopped?: StopResult['notStopped'];
}

/**
 * What `up` left once it exited: the traces a service start leaves (see the
 * header). The case expects none of them: the refusal comes before the first
 * service start in `up.ts` (read in the code, see the header); a regression
 * that starts a service before it is seen here only through those traces. The
 * processes are read first and stopped in the `finally`, after the listeners
 * were read (a stopped process would free them) and whatever the other readings
 * do.
 */
async function whatUpLeft(install: Install, run: UpRun): Promise<UpLeft> {
  let read: ReadProcess[] = [];
  let stopTried = false;
  try {
    read = await processesLeft(install, run);
    const listening: string[] = [];
    for (const [name, port] of Object.entries(install.ports)) {
      for (const host of ['127.0.0.1', '::1']) {
        const answer = await accepts(host, port);
        if (answer !== false)
          listening.push(`${name} ${host}${answer === true ? '' : ` (${answer})`}`);
      }
    }
    const files = {
      pgData: filesUnder(join(install.home, 'pg-data')),
      logs: filesUnder(join(install.home, 'logs')),
      pids: filesUnder(join(install.home, 'pids')),
      config: JSON.parse(readFileSync(install.configFile, 'utf-8')) as unknown,
    };
    stopTried = true;
    const stop = await stopLeft(install, read);
    return {
      ...files,
      listening,
      ...(READER.kind === 'none'
        ? {}
        : { processes: read.map((p) => p.pid), notStopped: stop.notStopped }),
    };
  } finally {
    // Whatever a reading above threw: what was read is still stopped.
    if (!stopTried && read.length > 0) await stopLeft(install, read);
  }
}

/** What the case expects after the refusal: none of the traces of a service start. */
function nothingLeft(install: Install): UpLeft {
  return {
    pgData: [],
    logs: [],
    pids: [],
    config: install.config,
    listening: [],
    ...(READER.kind === 'none' ? {} : { processes: [], notStopped: [] }),
  };
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe.skipIf(V6_ABSENT !== null)(
  `the real \`up\`, until its refusal${V6_ABSENT === null ? '' : ` [SKIPPED: ${V6_ABSENT}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it(`[::1] of the web port held by another program: \`up\` refuses it by name, exits 1, and leaves none of the traces of a service start${READER_SAID}`, async () => {
      const install = await newInstall('web-held');
      const release = await holdV6(install.ports.web);
      let run: Awaited<ReturnType<typeof runUp>>;
      try {
        run = await runUp(install);
      } finally {
        await release();
      }
      const left = await whatUpLeft(install, run);
      const refusal = portConflictRefusal(
        [{ port: install.ports.web, address: '[::1]', pid: OUR_PID }],
        install.configFile,
      );
      expect(
        {
          exitCode: run.exitCode,
          refused: count(run.output, `Error: ${refusal}`),
          ...left,
        },
        run.output,
      ).toEqual({ exitCode: 1, refused: 1, ...nothingLeft(install) });
    }, 240_000); // 120 s + 2 readings x QT

    it(`[::1] of the database port and of the web port held: the database one is said and not refused, the web one refused, in that order, once each${READER_SAID}`, async () => {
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
      const left = await whatUpLeft(install, run);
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
          ...left,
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
    }, 240_000); // 120 s + 2 readings x QT
  },
);
