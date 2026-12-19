// outliving.test.ts — how a program that must outlive its launcher is started
// (`startOutliving`), and how `up` finds the pid it records (#1274).
//
// Pure: nothing is started here. That cmd.exe really passes the values as they
// are, and that the service outlives its launcher with no console, is measured
// on Windows by console-window-windows.test.ts (CI only).

import { describe, expect, it } from 'vitest';
import {
  OUTLIVING_ARG_ENV_PREFIX,
  OUTLIVING_FILE_ENV,
  OUTLIVING_LOG_ENV,
  outlivingEnv,
  outlivingSpawn,
  windowsOutlivingLine,
  type OutlivingStart,
} from '../lib/outliving.ts';
import { outlivingServicePids, ServiceExitedError, type ProcessRecord } from '../lib/processes.ts';

/** Paths and arguments holding every character cmd.exe reads outside quotes. */
const AWKWARD: OutlivingStart = {
  file: 'C:\\Program Files (x86)\\nodal & co\\100% ^x !y\\node.exe',
  args: ['C:\\a (b)\\runner & web.js', '50%off', '^caret', '!bang!', '%PATH%', 'plain'],
  cwd: 'C:\\work (1)\\a&b',
  env: { PATH: 'C:\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe', DROPPED: undefined },
  logFile: 'C:\\logs & more\\100%\\runner.log',
};

const PLAIN: OutlivingStart = {
  file: 'C:\\node\\node.exe',
  args: ['a.js', 'b', 'c', 'd', 'e', 'f'],
  cwd: 'C:\\work',
  env: { PATH: 'C:\\bin' },
  logFile: 'C:\\logs\\runner.log',
};

describe('the Windows command line of startOutliving @cap:installer-et-demarrer/moteur', () => {
  it('is a constant: the same line whatever the values, given the same number of arguments', () => {
    const awkward = outlivingSpawn(AWKWARD, 'win32');
    const plain = outlivingSpawn(PLAIN, 'win32');
    expect(awkward.args).toEqual(plain.args);
    expect(awkward.args).toEqual([
      '/d',
      '/v:off',
      '/s',
      '/c',
      '""%NODAL_OUTLIVING_FILE%" "%NODAL_OUTLIVING_ARG_1%" "%NODAL_OUTLIVING_ARG_2%" ' +
        '"%NODAL_OUTLIVING_ARG_3%" "%NODAL_OUTLIVING_ARG_4%" "%NODAL_OUTLIVING_ARG_5%" ' +
        '"%NODAL_OUTLIVING_ARG_6%" >> "%NODAL_OUTLIVING_LOG%" 2>&1"',
    ]);
    // No value reaches the line itself.
    const line = awkward.args.join(' ');
    for (const value of [AWKWARD.file, ...AWKWARD.args, AWKWARD.logFile]) {
      if (value !== '%PATH%') expect(line).not.toContain(value);
    }
  });

  it('depends on the number of arguments only', () => {
    expect(windowsOutlivingLine(0)).toBe(
      '""%NODAL_OUTLIVING_FILE%" >> "%NODAL_OUTLIVING_LOG%" 2>&1"',
    );
    expect(windowsOutlivingLine(2)).toBe(
      '""%NODAL_OUTLIVING_FILE%" "%NODAL_OUTLIVING_ARG_1%" "%NODAL_OUTLIVING_ARG_2%" >> "%NODAL_OUTLIVING_LOG%" 2>&1"',
    );
  });

  it('puts the values in the environment as they are, over the whole environment of the program', () => {
    const env = outlivingSpawn(AWKWARD, 'win32').options.env as Record<string, string>;
    expect(env[OUTLIVING_FILE_ENV]).toBe(AWKWARD.file);
    AWKWARD.args.forEach((a, i) => expect(env[`${OUTLIVING_ARG_ENV_PREFIX}${i + 1}`]).toBe(a));
    expect(env[`${OUTLIVING_ARG_ENV_PREFIX}${AWKWARD.args.length + 1}`]).toBeUndefined();
    expect(env[OUTLIVING_LOG_ENV]).toBe(AWKWARD.logFile);
    expect(env['PATH']).toBe('C:\\bin');
    expect('DROPPED' in env).toBe(false);
  });

  it('starts cmd.exe hidden, not detached, with no inherited descriptor, from ComSpec of the program environment', () => {
    const spawn = outlivingSpawn(AWKWARD, 'win32');
    expect(spawn.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spawn.options).toMatchObject({
      cwd: AWKWARD.cwd,
      extendEnv: false,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    expect(spawn.options.detached).toBeUndefined();
    expect(outlivingSpawn({ ...PLAIN, env: { PATH: 'x' } }, 'win32').file).toBe('cmd.exe');
  });

  it('refuses, before anything starts, a value the quoting cannot carry as it is', () => {
    const cases: Array<[Partial<OutlivingStart>, RegExp]> = [
      [{ args: ['say "hi"'] }, /argument 1 .*double quote/],
      [{ args: ['a', 'line\nbreak'] }, /argument 2 .*line break/],
      [{ args: ['C:\\dir\\'] }, /argument 1 .*ends in a backslash/],
      [{ args: [''] }, /argument 1 .*empty/],
      [{ file: 'C:\\x"y\\node.exe' }, /the program .*double quote/],
      [{ logFile: 'C:\\logs\\' }, /the log file .*backslash/],
    ];
    for (const [change, reason] of cases) {
      const start = { ...PLAIN, ...change };
      expect(() => outlivingEnv(start)).toThrow(/OUTLIVING_VALUE_NOT_PASSABLE/);
      expect(() => outlivingSpawn(start, 'win32')).toThrow(reason);
    }
  });
});

describe('startOutliving off Windows @cap:installer-et-demarrer/moteur', () => {
  it('starts the program itself, leading its own process group, its output on a descriptor it owns', () => {
    const opened: string[] = [];
    const spawn = outlivingSpawn(AWKWARD, 'linux', (path) => {
      opened.push(path);
      return 42;
    });
    expect(spawn.file).toBe(AWKWARD.file);
    expect(spawn.args).toEqual(AWKWARD.args);
    expect(opened).toEqual([AWKWARD.logFile]);
    expect(spawn.options).toMatchObject({
      cwd: AWKWARD.cwd,
      extendEnv: false,
      stdio: ['ignore', 42, 42],
      detached: true,
    });
    const env = spawn.options.env as Record<string, string>;
    expect(env[OUTLIVING_FILE_ENV]).toBeUndefined();
    expect(env['PATH']).toBe('C:\\bin');
  });
});

// ── outlivingServicePids ─────────────────────────────────────────────────────

// Creation instants that follow the pids of the fixtures: cmd.exe (100, 200)
// is created before what it starts (101, 102, 201, 202).
function rec(
  pid: number,
  ppid: number,
  name: string,
  startedAt = String(1_000_000 + pid),
): ProcessRecord {
  return { pid, ppid, name, startedAt };
}

/** A clock that only moves when the code under test sleeps or reads. */
function fakeDeps(readings: Array<ProcessRecord[]>, readMs = 100) {
  let now = 0;
  const seen: number[] = [];
  return {
    seen,
    deps: {
      platform: 'win32' as NodeJS.Platform,
      read: async (timeoutMs: number) => {
        seen.push(timeoutMs);
        now += readMs;
        const rows = readings.length > 1 ? readings.shift()! : (readings[0] ?? []);
        return new Map(rows.map((r) => [r.pid, r]));
      },
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    },
  };
}

const RUNNER_CMD = { pid: 100, exitCode: null, signalCode: null };
const WEB_CMD = { pid: 200, exitCode: null, signalCode: null };

describe('outlivingServicePids: the pid up records is the service, never cmd.exe @cap:installer-et-demarrer/moteur', () => {
  it('reads both services in each reading, skips the console host, and waits for a child not yet started', async () => {
    const { deps, seen } = fakeDeps([
      [
        rec(100, 1, 'cmd.exe'),
        rec(101, 100, 'conhost.exe'),
        rec(102, 100, 'node.exe'),
        rec(200, 1, 'cmd.exe'),
      ],
      [
        rec(100, 1, 'cmd.exe'),
        rec(102, 100, 'node.exe'),
        rec(200, 1, 'cmd.exe'),
        rec(201, 200, 'conhost.exe'),
        rec(202, 200, 'node.exe'),
      ],
    ]);
    const pids = await outlivingServicePids(
      [
        { service: 'runner', child: RUNNER_CMD },
        { service: 'web', child: WEB_CMD },
      ],
      deps,
      30_000,
    );
    expect([...pids]).toEqual([
      ['runner', 102],
      ['web', 202],
    ]);
    // Two readings for two services, each bounded by what is left of the budget.
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(30_000);
    expect(seen[1]!).toBeLessThan(30_000);
  });

  it('off Windows: the pid of the process started, with no reading', async () => {
    const { deps, seen } = fakeDeps([]);
    const pids = await outlivingServicePids([{ service: 'runner', child: RUNNER_CMD }], {
      ...deps,
      platform: 'linux',
    });
    expect([...pids]).toEqual([['runner', 100]]);
    expect(seen).toEqual([]);
  });

  it('fails loud, naming what is missing, when the budget is spent', async () => {
    const { deps } = fakeDeps([[rec(100, 1, 'cmd.exe'), rec(101, 100, 'conhost.exe')]], 1_000);
    await expect(
      outlivingServicePids([{ service: 'web', child: WEB_CMD }], deps, 5_000),
    ).rejects.toThrow(
      /OUTLIVING_SERVICE_NOT_FOUND: .*within 5000 ms; last reading: not yet started by: web \(cmd\.exe pid 200\)/,
    );
  });

  it('says when the process table could not be read', async () => {
    const { deps } = fakeDeps([[]], 1_000);
    await expect(
      outlivingServicePids([{ service: 'runner', child: RUNNER_CMD }], deps, 3_000),
    ).rejects.toThrow(/the process table could not be read/);
  });

  it('a cmd.exe that has ended is the service ending, with its exit code', async () => {
    const { deps } = fakeDeps([[]]);
    const err = await outlivingServicePids(
      [{ service: 'web', child: { pid: 200, exitCode: 3, signalCode: null } }],
      deps,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceExitedError);
    expect((err as ServiceExitedError).service).toBe('web');
    expect((err as ServiceExitedError).exitCode).toBe(3);
  });

  it('two children under one cmd.exe: none is recorded in its place', async () => {
    const { deps } = fakeDeps([
      [rec(100, 1, 'cmd.exe'), rec(102, 100, 'node.exe'), rec(103, 100, 'node.exe')],
    ]);
    await expect(
      outlivingServicePids([{ service: 'runner', child: RUNNER_CMD }], deps),
    ).rejects.toThrow(/has 2 children \(node\.exe 102, node\.exe 103\)/);
  });

  it("a process an earlier holder of cmd.exe's number created is never taken for the service (#844)", async () => {
    // Windows never rewrites a parent pid: csrss, created long before this
    // cmd.exe by an earlier holder of 100, still names 100 as its parent.
    const stranger = rec(90, 100, 'csrss.exe', '500');
    const { deps } = fakeDeps([
      [rec(100, 1, 'cmd.exe'), stranger],
      [rec(100, 1, 'cmd.exe'), stranger, rec(102, 100, 'node.exe')],
    ]);
    const pids = await outlivingServicePids([{ service: 'runner', child: RUNNER_CMD }], deps);
    expect([...pids]).toEqual([['runner', 102]]);
  });

  it('a cmd.exe the reading does not show yet has no child: nothing is recorded in its place', async () => {
    const { deps } = fakeDeps([[rec(102, 100, 'node.exe')]], 1_000);
    await expect(
      outlivingServicePids([{ service: 'runner', child: RUNNER_CMD }], deps, 3_000),
    ).rejects.toThrow(/not yet started by: runner \(cmd\.exe pid 100\)/);
  });

  it('a cmd.exe ended by a signal is the service ending, said with the signal, and no table is read', async () => {
    const { deps, seen } = fakeDeps([[rec(100, 1, 'cmd.exe'), rec(102, 100, 'node.exe')]]);
    const err = await outlivingServicePids(
      [{ service: 'runner', child: { pid: 100, exitCode: null, signalCode: 'SIGTERM' } }],
      deps,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceExitedError);
    expect(err).toMatchObject({ service: 'runner', exitCode: null, signal: 'SIGTERM' });
    expect((err as Error).message).toBe(
      'runner exited during the start (ended by SIGTERM, no exit code)',
    );
    expect(seen).toEqual([]);
  });

  it('a cmd.exe that ends while the table is read: the table is not used, whoever holds its number now', async () => {
    // cmd ends during the reading; Node closes its handle and the number is
    // given to chrome, whose one child the table also shows. Recording that
    // child as the runner would make `down` stop it.
    const cmd = { pid: 100, exitCode: null as number | null, signalCode: null };
    let now = 0;
    const deps = {
      platform: 'win32' as NodeJS.Platform,
      read: async () => {
        cmd.exitCode = 1;
        now += 100;
        const rows = [rec(100, 1, 'chrome.exe', '5000000'), rec(150, 100, 'node.exe', '5000001')];
        return new Map(rows.map((r) => [r.pid, r]));
      },
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    };
    const err = await outlivingServicePids([{ service: 'runner', child: cmd }], deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ServiceExitedError);
    expect(err).toMatchObject({ service: 'runner', exitCode: 1, signal: null });
  });

  it('a launch with no pid was never started', async () => {
    const { deps } = fakeDeps([]);
    await expect(
      outlivingServicePids(
        [{ service: 'runner', child: { pid: undefined, exitCode: null, signalCode: null } }],
        deps,
      ),
    ).rejects.toThrow(/the runner was not started \(no pid\)/);
  });
});
