// postgres-launch.test.ts — how Nodal launches Postgres's programs (#1263).
//
// Nothing is really launched: every launch goes through an injected spawner
// that records what it was given (file, argv, cwd, env, options) and plays a
// scripted program. What is asserted is what reaches the system: the argv and
// the environment of each launch, its options, and the text a failure shows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  appendFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  boundFailureText,
  ClusterStartError,
  initCluster,
  launch,
  launchOptions,
  PG_CTL_STOP_REQUEST_BOUND_MS,
  READ_BOUND_BYTES,
  runPgCtlStop,
  START_FAILURE_TEXT_MAX_BYTES,
  START_LOG_NAME,
  startCluster,
  type ClusterBinaries,
  type Spawner,
} from '../lib/postgres-launch.ts';

/** One launch, as the spawner received it. */
interface Call {
  file: string;
  args: string[];
  options: SpawnOptions;
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  killedByHandle = false;
  /** What the program does when it is ended through its handle. */
  onKill: () => void = () => this.emit('exit', null, 'SIGTERM');
  kill(): boolean {
    this.killedByHandle = true;
    this.onKill();
    return true;
  }
}

/** A program: what it does once launched. */
type Program = (child: FakeChild, call: Call) => void;

function fakeSpawner(program: Program): { spawner: Spawner; calls: Call[]; children: FakeChild[] } {
  const calls: Call[] = [];
  const children: FakeChild[] = [];
  const spawner: Spawner = (file, args, options) => {
    const call = { file, args, options };
    calls.push(call);
    const child = new FakeChild();
    children.push(child);
    setImmediate(() => program(child, call));
    return child as unknown as ChildProcess;
  };
  return { spawner, calls, children };
}

/** Writes `out` (and `err`) and exits with `code`. */
const exits =
  (code: number, out = '', err = ''): Program =>
  (child) => {
    if (out !== '') child.stdout.write(out);
    if (err !== '') child.stderr.write(err);
    child.emit('exit', code, null);
  };

let platform: PropertyDescriptor | undefined;
const asPlatform = (value: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value, configurable: true });
};

let root: string;
let bins: ClusterBinaries;

beforeEach(() => {
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  root = mkdtempSync(join(tmpdir(), 'nodal-pg-launch-'));
  const bin = join(root, 'pg bin');
  mkdirSync(bin);
  bins = {
    bin,
    initdb: join(bin, 'initdb'),
    pgCtl: join(bin, 'pg_ctl'),
    postgres: join(bin, 'postgres'),
  };
});

afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

/** The standard streams of THIS process, which no launch may be handed. */
const OWN_STDIO: readonly unknown[] = [
  'inherit',
  0,
  1,
  2,
  process.stdout,
  process.stderr,
  process.stdin,
];

/** What every launch is: hidden, not detached, never this process's output. */
function expectContained(call: Call, system: 'win32' | 'posix'): void {
  expect(call.options.windowsHide).toBe(true);
  expect(call.options.detached).toBe(false);
  const stdio = call.options.stdio as unknown[];
  expect(Array.isArray(stdio)).toBe(true);
  for (const entry of stdio) expect(OWN_STDIO).not.toContain(entry);
  // On Windows no entry is a descriptor at all: one would take the hidden
  // console away (libuv src/win/process.c, UV_INHERIT_FD).
  if (system === 'win32') for (const entry of stdio) expect(['ignore', 'pipe']).toContain(entry);
}

describe('every launch of a Postgres program @cap:installer-et-demarrer/moteur', () => {
  it('initdb, pg_ctl start and pg_ctl stop: hidden, not detached, no inherited output, on both systems', async () => {
    for (const system of ['win32', 'linux'] as const) {
      asPlatform(system);
      const logDir = join(root, `logs-${system}`);
      mkdirSync(logDir, { recursive: true });
      const fake = fakeSpawner(exits(0));
      const env = { PGDATA: join(root, 'data') };
      await initCluster({
        bins,
        dataDir: join(root, 'staging'),
        user: 'nodalai',
        password: 'pw',
        env,
        spawner: fake.spawner,
      });
      await startCluster({
        bins,
        dataDir: join(root, 'data'),
        port: 25432,
        logDirectory: logDir,
        env,
        spawner: fake.spawner,
      });
      await runPgCtlStop(bins, env, fake.spawner);
      expect(fake.calls).toHaveLength(3);
      for (const call of fake.calls) expectContained(call, system === 'win32' ? 'win32' : 'posix');
    }
  });

  it('a file output is refused on Windows, before anything is launched', () => {
    asPlatform('win32');
    expect(() =>
      launchOptions({
        file: 'pg_ctl',
        args: [],
        cwd: root,
        env: {},
        output: { kind: 'file', fd: 7 },
        boundMs: 1000,
      }),
    ).toThrow(/POSTGRES_LAUNCH_FILE_OUTPUT_ON_WINDOWS/);
  });
});

describe("launch: to the exit, or to Nodal's bound @cap:installer-et-demarrer/moteur", () => {
  it('returns the exit code, both streams in order, and the standard output alone', async () => {
    const fake = fakeSpawner((child) => {
      child.stdout.write('one\n');
      child.stderr.write('two\n');
      child.emit('exit', 3, null);
    });
    const r = await launch(
      { file: 'x', args: ['a'], cwd: root, env: {}, output: { kind: 'pipes' }, boundMs: 5000 },
      fake.spawner,
    );
    expect(r).toMatchObject({
      exitCode: 3,
      boundReached: false,
      startError: null,
      stdout: 'one\n',
    });
    expect(r.text).toBe('one\ntwo\n');
  });

  it('past the bound, ends the program through ITS handle and says so', async () => {
    const fake = fakeSpawner(() => {
      /* never exits by itself */
    });
    const r = await launch(
      { file: 'x', args: [], cwd: root, env: {}, output: { kind: 'pipes' }, boundMs: 50 },
      fake.spawner,
    );
    expect(r.boundReached).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(fake.children[0]!.killedByHandle).toBe(true);
  });

  it("on the caller's request, ends the program through ITS handle, before the bound", async () => {
    const fake = fakeSpawner(() => {
      /* never exits by itself */
    });
    const request = new AbortController();
    const outcome = launch(
      {
        file: 'x',
        args: [],
        cwd: root,
        env: {},
        output: { kind: 'pipes' },
        boundMs: 60_000,
        end: request.signal,
      },
      fake.spawner,
    );
    await new Promise((r) => setImmediate(r));
    expect(fake.children[0]!.killedByHandle).toBe(false);
    request.abort();
    const r = await outcome;
    expect({ killed: fake.children[0]!.killedByHandle, exitCode: r.exitCode }).toEqual({
      killed: true,
      exitCode: null,
    });
    expect(r.boundReached).toBe(false);
  });

  it('a request made before the launch ends the program at once', async () => {
    const fake = fakeSpawner(() => {
      /* never exits by itself */
    });
    const r = await launch(
      {
        file: 'x',
        args: [],
        cwd: root,
        env: {},
        output: { kind: 'pipes' },
        boundMs: 60_000,
        end: AbortSignal.abort(),
      },
      fake.spawner,
    );
    expect({ killed: fake.children[0]!.killedByHandle, exitCode: r.exitCode }).toEqual({
      killed: true,
      exitCode: null,
    });
  });

  it('a program that cannot be started is a startError, never a throw', async () => {
    const r = await launch(
      { file: 'x', args: [], cwd: root, env: {}, output: { kind: 'pipes' }, boundMs: 5000 },
      () => {
        throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
      },
    );
    expect(r.startError?.message).toBe('spawn x ENOENT');
    const viaEvent = fakeSpawner((child) => child.emit('error', new Error('spawn EACCES')));
    const r2 = await launch(
      { file: 'x', args: [], cwd: root, env: {}, output: { kind: 'pipes' }, boundMs: 5000 },
      viaEvent.spawner,
    );
    expect(r2.startError?.message).toBe('spawn EACCES');
  });

  it('keeps only the last READ_BOUND_BYTES of what a program writes', async () => {
    const fake = fakeSpawner((child) => {
      child.stdout.write('A'.repeat(READ_BOUND_BYTES));
      child.stdout.write('B'.repeat(100));
      child.emit('exit', 0, null);
    });
    const r = await launch(
      { file: 'x', args: [], cwd: root, env: {}, output: { kind: 'pipes' }, boundMs: 5000 },
      fake.spawner,
    );
    expect(Buffer.byteLength(r.text)).toBe(READ_BOUND_BYTES);
    expect(r.text.endsWith('B'.repeat(100))).toBe(true);
  });
});

describe('pg_ctl start, in the form of each system @cap:installer-et-demarrer/moteur', () => {
  it('POSIX: cwd is the folder of the binaries, `-p ./postgres`, PGDATA in the env, no person path on the command line, output to the start log', async () => {
    asPlatform('linux');
    const dataDir = join(root, 'home of Ann', 'pg-data');
    const logDir = join(root, 'home of Ann', 'logs');
    mkdirSync(logDir, { recursive: true });
    let outputIsStartLog = false;
    const fake = fakeSpawner((child, call) => {
      const fd = (call.options.stdio as unknown[])[1] as number;
      const s = fstatSync(fd);
      const log = statSync(join(logDir, START_LOG_NAME));
      outputIsStartLog = s.ino === log.ino && s.dev === log.dev;
      exits(0)(child, call);
    });
    await startCluster({
      bins,
      dataDir,
      port: 25432,
      logDirectory: logDir,
      env: { PGDATA: dataDir },
      spawner: fake.spawner,
    });
    const call = fake.calls[0]!;
    expect(call.file).toBe(bins.pgCtl);
    expect(call.args).toEqual(['start', '-p', './postgres', '-o', '-p 25432', '-w', '-t', '180']);
    expect(call.options.cwd).toBe(bins.bin);
    expect((call.options.env as NodeJS.ProcessEnv)['PGDATA']).toBe(dataDir);
    for (const arg of call.args) {
      expect(arg).not.toContain(root);
      expect(arg).not.toBe('-D');
    }
    expect(outputIsStartLog).toBe(true);
  });

  it('when its end signal fires, pg_ctl is ended through its handle and the start says it was stopped, on both systems', async () => {
    for (const system of ['linux', 'win32'] as const) {
      asPlatform(system);
      const dataDir = join(root, `pg-data-${system}`);
      const logDir = join(root, `logs-end-${system}`);
      mkdirSync(logDir, { recursive: true });
      const end = new AbortController();
      const fake = fakeSpawner(() => end.abort());
      await expect(
        startCluster({
          bins,
          dataDir,
          port: 25432,
          logDirectory: logDir,
          env: { PGDATA: dataDir },
          end: end.signal,
          spawner: fake.spawner,
        }),
      ).rejects.toThrow(
        /^EMBEDDED_POSTGRES_START_STOPPED: a stop was asked while the database was starting; pg_ctl was ended at the stop's deadline$/,
      );
      expect(fake.children[0]!.killedByHandle).toBe(true);
    }
  });

  it('Windows: cwd is the log folder, `-l postgres.log` constant and relative, no -D, no -p, pipes', async () => {
    asPlatform('win32');
    const dataDir = join(root, 'pg-data');
    const logDir = join(root, 'logs');
    mkdirSync(logDir, { recursive: true });
    const fake = fakeSpawner(exits(0));
    await startCluster({
      bins,
      dataDir,
      port: 25432,
      logDirectory: logDir,
      env: { PGDATA: dataDir },
      spawner: fake.spawner,
    });
    const call = fake.calls[0]!;
    expect(call.args).toEqual(['start', '-l', 'postgres.log', '-o', '-p 25432', '-w', '-t', '180']);
    expect(call.args).not.toContain('-D');
    expect(call.args).not.toContain('-p');
    expect(call.options.cwd).toBe(logDir);
    expect((call.options.env as NodeJS.ProcessEnv)['PGDATA']).toBe(dataDir);
    expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('a failed start shows what THIS start wrote: pg_ctl, then the start log, then the collector, each from its position before', async () => {
    asPlatform('win32');
    const logDir = join(root, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, START_LOG_NAME), 'OLD START LINE\n');
    writeFileSync(join(logDir, 'postgresql-2026-12-19.log'), 'OLD COLLECTOR LINE\n');
    const fake = fakeSpawner((child, call) => {
      appendFileSync(join(logDir, START_LOG_NAME), 'FATAL:  could not create lock file\n');
      appendFileSync(
        join(logDir, 'postgresql-2026-12-19.log'),
        'LOG:  database system is shut down\n',
      );
      exits(
        1,
        'waiting for server to start.... stopped waiting\n',
        'pg_ctl: could not start server\n',
      )(child, call);
    });
    const failure = await startCluster({
      bins,
      dataDir: join(root, 'pg-data'),
      port: 25432,
      logDirectory: logDir,
      env: {},
      spawner: fake.spawner,
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ClusterStartError);
    const text = (failure as Error).message;
    expect(text).toBe(
      'pg_ctl could not start the database (exit 1):\n' +
        'waiting for server to start.... stopped waiting\n' +
        'pg_ctl: could not start server\n' +
        'FATAL:  could not create lock file\n' +
        'LOG:  database system is shut down',
    );
    expect(text).not.toContain('OLD');
  });
});

describe('the text of a failed start is bounded @cap:installer-et-demarrer/moteur', () => {
  it('under the bound: every source whole, in order', () => {
    expect(boundFailureText(['a\n', 'b'], '/logs')).toBe('a\nb');
  });

  it('over the bound: the END kept, cut at a line start, the cut said with where to read the whole', () => {
    const lines = Array.from(
      { length: 400 },
      (_, i) => `line ${String(i).padStart(3, '0')} ${'x'.repeat(20)}`,
    );
    const text = boundFailureText([lines.join('\n')], '/the/logs');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(START_FAILURE_TEXT_MAX_BYTES);
    const [notice, first, ...rest] = text.split('\n');
    expect(notice).toBe('(the beginning is cut; the whole is in /the/logs)');
    expect(lines).toContain(first);
    expect(rest.at(-1)).toBe(lines.at(-1));
  });
});

describe('initdb @cap:installer-et-demarrer/moteur', () => {
  it('creates the cluster in the folder given as PGDATA, the password in a file of its own, removed afterwards', async () => {
    let pwfileSeen: { path: string; content: string } | null = null;
    const fake = fakeSpawner((child, call) => {
      const arg = call.args.find((a) => a.startsWith('--pwfile='))!;
      const path = arg.slice('--pwfile='.length);
      pwfileSeen = { path, content: readFileSync(path, 'utf-8') };
      exits(0)(child, call);
    });
    const staging = join(root, 'pg-data.creating-1');
    await initCluster({
      bins,
      dataDir: staging,
      user: 'nodalai',
      password: 's3cret',
      env: { PGDATA: join(root, 'pg-data') },
      spawner: fake.spawner,
    });
    const call = fake.calls[0]!;
    expect(call.file).toBe(bins.initdb);
    expect(call.args.filter((a) => !a.startsWith('--pwfile='))).toEqual([
      '--auth=password',
      '--username=nodalai',
      '--encoding=UTF8',
      '--locale=C',
    ]);
    expect((call.options.env as NodeJS.ProcessEnv)['PGDATA']).toBe(staging);
    expect(pwfileSeen!.content).toBe('s3cret\n');
    expect(existsSync(pwfileSeen!.path)).toBe(false);
  });

  it('a stop asked while initdb runs ends initdb through its handle, says so, and leaves no password file', async () => {
    let pwfile = '';
    const request = new AbortController();
    const fake = fakeSpawner((_child, call) => {
      pwfile = call.args.find((a) => a.startsWith('--pwfile='))!.slice('--pwfile='.length);
      request.abort();
    });
    await expect(
      initCluster({
        bins,
        dataDir: join(root, 's'),
        user: 'u',
        password: 'p',
        env: {},
        end: request.signal,
        spawner: fake.spawner,
      }),
    ).rejects.toThrow(
      /^EMBEDDED_POSTGRES_START_STOPPED: a stop was asked while the database was being created; initdb was ended$/,
    );
    expect(fake.children[0]!.killedByHandle).toBe(true);
    expect(existsSync(pwfile)).toBe(false);
  });

  it('a failed initdb says its code and its own words, and leaves no password file', async () => {
    let pwfile = '';
    const fake = fakeSpawner((child, call) => {
      pwfile = call.args.find((a) => a.startsWith('--pwfile='))!.slice('--pwfile='.length);
      exits(1, '', 'initdb: error: cannot be run as root\n')(child, call);
    });
    await expect(
      initCluster({
        bins,
        dataDir: join(root, 's'),
        user: 'u',
        password: 'p',
        env: {},
        spawner: fake.spawner,
      }),
    ).rejects.toThrow(
      /^EMBEDDED_POSTGRES_INITDB_FAILED: initdb exited 1:\ninitdb: error: cannot be run as root$/,
    );
    expect(existsSync(pwfile)).toBe(false);
  });
});

describe('pg_ctl stop @cap:installer-et-demarrer/moteur', () => {
  it('fast mode, the request only (-W), the cluster as PGDATA', async () => {
    const fake = fakeSpawner(exits(0));
    await runPgCtlStop(bins, { PGDATA: '/d' }, fake.spawner);
    expect(fake.calls[0]!.args).toEqual(['stop', '-m', 'fast', '-W']);
    expect((fake.calls[0]!.options.env as NodeJS.ProcessEnv)['PGDATA']).toBe('/d');
  });

  it('under its own bound, which no caller budget shortens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = fakeSpawner(() => {
      /* never exits by itself */
    });
    const outcome = runPgCtlStop(bins, { PGDATA: '/d' }, fake.spawner);
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(PG_CTL_STOP_REQUEST_BOUND_MS - 1);
    expect(fake.children[0]!.killedByHandle).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.children[0]!.killedByHandle).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await outcome).boundReached).toBe(true);
  });
});
