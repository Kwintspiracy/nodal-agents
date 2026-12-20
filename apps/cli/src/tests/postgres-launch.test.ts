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
  canonicalBinPath,
  ClusterStartError,
  initCluster,
  launch,
  launchOptions,
  PG_CTL_STOP_REQUEST_BOUND_MS,
  READ_BOUND_BYTES,
  refuseBinaryFolder,
  refuseFolderTheShellRewrites,
  refuseRoot,
  posixShellQuestionLine,
  runPgCtlStop,
  runsAsRoot,
  SHELL_QUESTION_TIMEOUT_MS,
  shellQuestionLine,
  shellWouldRunFrom,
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
  it('initdb, pg_ctl start, pg_ctl stop and the shell question: hidden, not detached, no inherited output, on both systems', async () => {
    for (const system of ['win32', 'linux'] as const) {
      asPlatform(system);
      const logDir = join(root, `logs-${system}`);
      mkdirSync(logDir, { recursive: true });
      const fake = fakeSpawner((child, call) => {
        // The shell question answers with the folder as asked.
        if (call.args[0] === '/c' || call.args[0] === '-c')
          exits(0, `${canonicalBinPath(bins.bin)}\r\n`)(child, call);
        else exits(0)(child, call);
      });
      const env = { PGDATA: join(root, 'data'), COMSPEC: 'C:\\Windows\\system32\\cmd.exe' };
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
      await refuseFolderTheShellRewrites(bins.bin, env, {
        spawner: fake.spawner,
        nodePath: 'node',
      });
      expect(fake.calls).toHaveLength(4);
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

describe('the folder of the binaries, refused before any launch @cap:installer-et-demarrer/moteur', () => {
  it('POSIX: /bin/sh is asked at the creation, `-c`, the path inside double quotes given to printf, that env exactly', async () => {
    asPlatform('linux');
    const env = { PGDATA: 'x', FOO: '1' };
    const bin = '/opt/a$FOO/bin';
    const fake = fakeSpawner(exits(0, '/opt/a1/bin/postgres\n'));
    const failure = await refuseBinaryFolder(bin, env, 'create', {
      spawner: fake.spawner,
    }).catch((e: unknown) => e);
    const call = fake.calls[0]!;
    expect({
      file: call.file,
      args: call.args,
      verbatim: call.options.windowsVerbatimArguments === true,
      envIsTheLaunchEnv: call.options.env === env,
      message: (failure as Error).message,
    }).toEqual({
      file: '/bin/sh',
      args: ['-c', `printf '%s\\n' "/opt/a$FOO/bin/postgres"`],
      verbatim: false,
      envIsTheLaunchEnv: true,
      message:
        `EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in ${bin}, and the system shell ` +
        "would rewrite that folder's name; Postgres hands it to that shell when it creates the database. " +
        'Install nodal-agents in a folder whose name the shell leaves as it is.',
    });
    expect(posixShellQuestionLine(bin)).toBe(call.args[1]);
  });

  it('POSIX: a name the shell gives back as it is passes; nothing is asked at a start', async () => {
    asPlatform('linux');
    const bin = '/opt/nodal$/bin';
    const asked = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\n`));
    await expect(
      refuseBinaryFolder(bin, {}, 'create', { spawner: asked.spawner }),
    ).resolves.toBeUndefined();
    expect(asked.calls).toHaveLength(1);
    const notAsked = fakeSpawner(exits(0, 'anything\n'));
    await expect(
      refuseBinaryFolder('/opt/$x/bin', {}, 'start', { spawner: notAsked.spawner }),
    ).resolves.toBeUndefined();
    expect(notAsked.calls).toEqual([]);
  });

  it('POSIX: a shell that cannot be started stops the creation, said, never assumed fine', async () => {
    asPlatform('linux');
    await expect(
      refuseBinaryFolder('/opt/b', {}, 'create', {
        spawner: () => {
          throw new Error('spawn /bin/sh ENOENT');
        },
      }),
    ).rejects.toThrow(
      'EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell (/bin/sh) how it reads the folder /opt/b: it could not be started (spawn /bin/sh ENOENT)',
    );
  });

  it('POSIX: a line the shell cannot run is a name it cannot read as written: refused', async () => {
    asPlatform('linux');
    // The folder is the only part of the line that varies: a shell that stops
    // on the line stopped on the name.
    await expect(
      refuseBinaryFolder('/opt/a\\/bin', {}, 'create', {
        spawner: fakeSpawner(exits(2, '', 'sh: 1: Syntax error\n')).spawner,
      }),
    ).rejects.toThrow(
      /^EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in \/opt\/a\\\/bin,/,
    );
    // A shell that printed the name and still failed gave no clean answer.
    await expect(
      refuseBinaryFolder('/opt/b', {}, 'create', {
        spawner: fakeSpawner(exits(1, `${canonicalBinPath('/opt/b')}\n`)).spawner,
      }),
    ).rejects.toThrow(/^EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in \/opt\/b,/);
  });

  it('Windows: the shell is asked with COMSPEC from the launch env, `/c`, the popen line, verbatim, that env exactly', async () => {
    asPlatform('win32');
    const env = { ComSpec: 'D:\\shells\\cmd.exe', PGDATA: 'x', FOO: '1' };
    // `%CD%` is cmd's own, not the environment's: the shell is asked.
    const bin = 'C:\\Users\\a%CD%b\\bin';
    const fake = fakeSpawner(exits(0, 'C:/Users/aC:\\pg\\binb/bin/postgres.exe\r\n'));
    const failure = await refuseBinaryFolder(bin, env, 'start', {
      spawner: fake.spawner,
      nodePath: 'C:\\node\\node.exe',
    }).catch((e: unknown) => e);
    const call = fake.calls[0]!;
    expect(call.file).toBe('D:\\shells\\cmd.exe');
    expect(call.args).toEqual(['/c', shellQuestionLine('C:\\node\\node.exe', bin)]);
    expect(call.args[1]).toBe(
      '""C:\\node\\node.exe" -p process.argv[1] "C:/Users/a%CD%b/bin/postgres.exe""',
    );
    expect(call.options.windowsVerbatimArguments).toBe(true);
    expect(call.options.env).toBe(env);
    expect((failure as Error).message).toBe(
      `EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in ${bin}, and the system shell ` +
        "would rewrite that folder's name; Postgres hands it to that shell at every start. " +
        'Install nodal-agents in a folder whose name the shell leaves as it is.',
    );
  });

  const rewrittenText = (bin: string, when: string): string =>
    `EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in ${bin}, and the system shell ` +
    `would rewrite that folder's name; Postgres hands it to that shell ${when}. ` +
    'Install nodal-agents in a folder whose name the shell leaves as it is.';

  it('POSIX: a name holding a form the shell would not leave as it is is refused, and the shell is never started', async () => {
    asPlatform('linux');
    const env = { HOME: '/home/someone' };
    const running = [
      '/opt/a$(touch w)b/bin',
      '/opt/a`touch w`b/bin',
      '/opt/a$((1+1))b/bin',
      '/opt/a${HOME@P}b/bin',
      '/opt/a"; touch w; "b/bin',
      '/opt/a$[X]b/bin',
      // A line continuation between `$` and what follows: the shell removes
      // it before reading, and so does the check.
      '/opt/a$\\\n(x)b/bin',
      '/opt/a$\\\n{HOME}b/bin',
      '/opt/a$\\\n[X]b/bin',
    ];
    for (const bin of running) {
      const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\n`));
      const failure = await refuseBinaryFolder(bin, env, 'create', { spawner: fake.spawner }).catch(
        (e: unknown) => e,
      );
      expect({ bin, message: (failure as Error).message, calls: fake.calls.length }).toEqual({
        bin,
        message: rewrittenText(bin, 'when it creates the database'),
        calls: 0,
      });
    }
    // Everything else is the shell's to say: asked, once each.
    for (const bin of [
      '/opt/nodal$/bin',
      '/opt/a$ b/bin',
      '/opt/a\\b/bin',
      '/opt/$HOME/bin',
      "/opt/a'b/bin",
      // Two backslashes before the newline are an escaped backslash, no
      // continuation: the check finds no form and the shell is asked. It
      // reads the two backslashes as one, so the question refuses the name
      // (posix-shell-question.test.ts: a backslash before a backslash).
      '/opt/a$\\\\\n(x)b/bin',
    ]) {
      const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\n`));
      await refuseBinaryFolder(bin, env, 'create', { spawner: fake.spawner });
      expect({ bin, calls: fake.calls.length }).toEqual({ bin, calls: 1 });
    }
  });

  it('Windows: a %NAME% defined in the launch env is refused at both moments, and the shell is never started', async () => {
    asPlatform('win32');
    const env = { X: 'q"q', Path: 'C:\\w' };
    for (const bin of [
      'C:\\p\\%X%&mkdir w&\\bin',
      'C:\\p\\%x%\\bin',
      'C:\\a%b%PATH%c\\bin',
      'C:\\p\\%UNSET%X%\\bin',
    ]) {
      for (const moment of ['create', 'start'] as const) {
        const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\r\n`));
        const failure = await refuseBinaryFolder(bin, env, moment, {
          spawner: fake.spawner,
          nodePath: 'node',
        }).catch((e: unknown) => e);
        expect({
          bin,
          moment,
          message: (failure as Error).message,
          calls: fake.calls.length,
        }).toEqual({ bin, moment, message: rewrittenText(bin, 'at every start'), calls: 0 });
      }
    }
    // A name the environment does not define, cmd's own (`%CD%`), a single
    // `%`, `!X!` (expanded after the line is split), `&`: asked.
    for (const bin of [
      'C:\\p\\%Y%\\bin',
      'C:\\p\\%CD%\\bin',
      'C:\\100%\\bin',
      'C:\\p\\!X!\\bin',
      'C:\\a&b\\bin',
    ]) {
      const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\r\n`));
      await refuseBinaryFolder(bin, env, 'start', { spawner: fake.spawner, nodePath: 'node' });
      expect({ bin, calls: fake.calls.length }).toEqual({ bin, calls: 1 });
    }
  });

  it('shellWouldRunFrom: one rule per shell, whatever the system Nodal runs on', () => {
    const env = { X: '1' };
    expect({
      posixSubstitution: shellWouldRunFrom('/a$(b)', 'linux', env),
      posixDarwin: shellWouldRunFrom('/a`b`', 'darwin', env),
      posixPercent: shellWouldRunFrom('/a%X%', 'linux', env),
      windowsDollar: shellWouldRunFrom('C:\\a$(b)', 'win32', env),
      windowsDefined: shellWouldRunFrom('C:\\a%X%', 'win32', env),
      windowsUnset: shellWouldRunFrom('C:\\a%X%', 'win32', { X: undefined }),
    }).toEqual({
      posixSubstitution: true,
      posixDarwin: true,
      posixPercent: false,
      windowsDollar: false,
      windowsDefined: true,
      windowsUnset: false,
    });
  });

  it("Windows: a ';' anywhere in the path is refused at both moments, said, before the shell is asked", async () => {
    asPlatform('win32');
    for (const bin of ['C:\\a;b\\bin', 'C:\\p;q\\plain\\bin', 'C:\\nodal\\bin;']) {
      for (const [moment, said] of [
        ['create', 'Nothing was created. '],
        ['start', 'The database was not started. '],
      ] as const) {
        const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\r\n`));
        await expect(
          refuseBinaryFolder(bin, {}, moment, { spawner: fake.spawner, nodePath: 'node' }),
        ).rejects.toThrow(
          `EMBEDDED_POSTGRES_FOLDER_UNLOADABLE: Postgres is installed in ${bin}, and Windows ` +
            "does not load a program's libraries from a folder whose path holds a ';'. " +
            `${said}Install nodal-agents in a folder whose path holds no ';'.`,
        );
        expect(fake.calls).toEqual([]);
      }
    }
  });

  it("POSIX: a ';' is no refusal there", async () => {
    asPlatform('linux');
    const fake = fakeSpawner(exits(0, `${canonicalBinPath('/opt/a;b/bin')}\n`));
    await expect(
      refuseBinaryFolder('/opt/a;b/bin', {}, 'create', { spawner: fake.spawner }),
    ).resolves.toBeUndefined();
  });

  it('Windows: a folder the shell leaves intact passes, at the creation and at a start', async () => {
    asPlatform('win32');
    const bin = 'C:\\Program Files\\nodal\\bin';
    for (const moment of ['create', 'start'] as const) {
      const fake = fakeSpawner(exits(0, `${canonicalBinPath(bin)}\r\n`));
      await expect(
        refuseBinaryFolder(bin, {}, moment, { spawner: fake.spawner, nodePath: 'node' }),
      ).resolves.toBeUndefined();
      expect(fake.calls[0]!.file).toBe('cmd.exe');
    }
  });

  it('Windows: a shell that cannot be asked stops the start, said, never assumed fine', async () => {
    asPlatform('win32');
    const env = { COMSPEC: 'C:\\cmd.exe' };
    const notReached = fakeSpawner(exits(1, '', "'node' is not recognized\r\n"));
    await expect(
      refuseFolderTheShellRewrites('C:\\b', env, {
        spawner: notReached.spawner,
        nodePath: 'C:\\n%X%\\node.exe',
      }),
    ).rejects.toThrow(
      /^EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell \(C:\\cmd\.exe\) how it reads the folder C:\\b: the program it was given to run, C:\\n%X%\\node\.exe, could not be reached through it \(exit 1\)/,
    );
    await expect(
      refuseFolderTheShellRewrites('C:\\b', env, {
        spawner: () => {
          throw new Error('spawn C:\\cmd.exe ENOENT');
        },
      }),
    ).rejects.toThrow(
      /could not ask the system shell \(C:\\cmd\.exe\).*could not be started \(spawn C:\\cmd\.exe ENOENT\)/,
    );
  });

  it('Windows: the path of the program the line runs is checked like the folder: a %NAME% defined there is not handed to the shell', async () => {
    asPlatform('win32');
    const fake = fakeSpawner(exits(0, 'C:/b/postgres.exe\r\n'));
    await expect(
      refuseFolderTheShellRewrites(
        'C:\\b',
        { COMSPEC: 'C:\\cmd.exe', X: '1' },
        { spawner: fake.spawner, nodePath: 'C:\\n%x%\\node.exe' },
      ),
    ).rejects.toThrow(
      'EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell (C:\\cmd.exe) how it reads the folder C:\\b: the path of the program it would run, C:\\n%x%\\node.exe, is one it would rewrite',
    );
    expect(fake.calls).toEqual([]);
  });

  it(`Windows: a shell that does not answer within ${SHELL_QUESTION_TIMEOUT_MS / 1000} s is said`, async () => {
    asPlatform('win32');
    vi.useFakeTimers();
    const silent = fakeSpawner((child) => {
      child.onKill = () => {
        /* does not even report its end */
      };
    });
    const asked = refuseFolderTheShellRewrites(
      'C:\\b',
      { COMSPEC: 'cmd.exe' },
      { spawner: silent.spawner },
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SHELL_QUESTION_TIMEOUT_MS + 6_000);
    expect(((await asked) as Error).message).toBe(
      'EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell (cmd.exe) how it reads the folder C:\\b: no answer within 15 s',
    );
    expect(silent.children[0]!.killedByHandle).toBe(true);
  });
});

describe('root, refused before anything is created @cap:installer-et-demarrer/moteur', () => {
  it('names the cause and says to use an ordinary account', () => {
    expect(() => refuseRoot(() => true)).toThrow(
      /^EMBEDDED_POSTGRES_ROOT_REFUSED: .*cannot run as root: Postgres refuses to\. Nothing was created\. Run nodal-agents from an ordinary account\.$/,
    );
    expect(() => refuseRoot(() => false)).not.toThrow();
  });

  it('root is uid 0 on a POSIX system, and never on Windows', () => {
    const table: Array<[NodeJS.Platform, number | undefined, boolean]> = [
      ['linux', 0, true],
      ['darwin', 0, true],
      ['freebsd', 0, true],
      ['linux', 1000, false],
      ['darwin', 501, false],
      ['linux', undefined, false],
      ['win32', undefined, false],
      ['win32', 0, false],
    ];
    expect(table.map(([p, uid]) => [p, uid, runsAsRoot(p, uid)])).toEqual(table);
  });
});
