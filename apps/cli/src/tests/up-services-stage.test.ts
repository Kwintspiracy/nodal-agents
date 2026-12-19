// up-services-stage.test.ts — `up`'s services stage (`startHoldingTheLock`),
// run after a database stage of the test's own: what it stops when a start
// fails, and when it hands the terminal back.
//
// `up` is split in two since #1311: `withStartedDatabase` (everything up to the
// database) hands a `StartedDatabase` to the services stage. Here that stage
// gets a database that is a handle and nothing else: its `stop` is recorded,
// no cluster is ever started. The programs are not started either: `spawnRunner`
// and `spawnWeb` are replaced at the module boundary, and so is the tree kill,
// which records the child it was asked to stop.
//
// What is asserted is what the stage DID: which child it stopped, whether the
// database was stopped, the error it threw, whether it handed over (the
// process's exit, replaced by a throw the test catches) or went through
// `shutdown`.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type * as ProcessesModule from '../lib/processes.ts';
import type * as RendererModule from '../lib/page-renderer.ts';

// A Nodal folder and a profile of their own, set before config.ts is loaded:
// the stage writes the launcher log and clears the pid record there.
const isolated = await vi.hoisted(async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-up-services-'));
  mkdirSync(join(root, 'user'));
  mkdirSync(join(root, 'home'));
  process.env['NODALAI_HOME'] = join(root, 'home');
  process.env['USERPROFILE'] = join(root, 'user');
  process.env['HOME'] = join(root, 'user');
  process.env['NODALAI_NO_BROWSER'] = '1';
  return root;
});
afterAll(() => rmSync(isolated, { recursive: true, force: true }));

const seen = vi.hoisted(() => ({
  /** The children the tree kill was asked to stop, by pid. */
  killed: [] as (number | undefined)[],
  /** What `spawnWeb` does: throw this, or start the stand-in. */
  webThrows: null as Error | null,
  /** Run while the page renderer's wait is in flight (a signal arriving then). */
  duringRenderer: (): void => {},
}));

/** A started program that never ends: the stand-in for a service. */
const standIn = vi.hoisted(
  () =>
    (pid: number): unknown =>
      Object.assign(new Promise<never>(() => {}), { pid, exitCode: null, signalCode: null }),
);

vi.mock('../lib/processes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessesModule>();
  return {
    ...actual,
    spawnRunner: () => standIn(4242),
    spawnWeb: () => {
      if (seen.webThrows !== null) throw seen.webThrows;
      return standIn(4343);
    },
    killProcessTree: async (child: { pid?: number }) => {
      seen.killed.push(child.pid);
    },
    outlivingServicePids: async () =>
      new Map([
        ['runner', 4242],
        ['web', 4343],
      ]),
    recordServiceTree: async () => ({ identified: [], unidentified: [], tableAvailable: false }),
  };
});

vi.mock('../lib/page-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof RendererModule>();
  return {
    ...actual,
    rendererInstallTurnedOff: () => true,
    ensureRendererAtStart: async () => {
      seen.duringRenderer();
      return 'off';
    },
  };
});

vi.mock('../lib/version.ts', () => ({
  getInstalledVersion: () => '0.0.0',
  readInstalledVersion: () => '0.0.0',
  getLatestVersion: async () => null,
  isNewerVersion: () => false,
}));

import { startHoldingTheLock, type StartedDatabase } from '../commands/up.ts';
import type { Config } from '../lib/config.ts';
import type { StopResult } from '../lib/postgres.ts';

const CONFIG: Config = {
  llm: { provider: 'ollama', baseURL: 'http://localhost:11434', model: 'llama3.2' },
  ports: { web: 3000, runner: 3001, postgres: 25432 },
  workerSecret: 'a'.repeat(32),
  authSecret: Buffer.alloc(32, 0x7a).toString('base64'),
  bind: 'loopback',
};

/** What the stage did to the database and to `up`'s teardown. */
interface Stage {
  started: StartedDatabase;
  databaseStops: number[];
  shutdowns: string[];
  stopRequest: AbortController;
}

function stage(): Stage {
  const databaseStops: number[] = [];
  const shutdowns: string[] = [];
  const stopRequest = new AbortController();
  const stopped: StopResult = { state: 'stopped', pid: 777 };
  const started = {
    config: CONFIG,
    databaseUrl: 'postgresql://nodalai:x@127.0.0.1:25432/nodalai',
    pg: {
      stop: async (budgetMs: number) => {
        databaseStops.push(budgetMs);
        return stopped;
      },
    },
    probes: {
      waitForRunner: async () => {},
      waitForWeb: async () => {},
      assertWebRenders: async () => {},
      runnerHealth: async () => ({ ok: true }),
    },
    webUrl: 'http://localhost:3000',
    runnerUrl: 'http://127.0.0.1:3001',
    running: { runner: null, web: null },
    // `up`'s real teardown ends the process; this one says it ran, and returns.
    shutdown: async (cause = 'signal') => {
      shutdowns.push(cause);
    },
    stopping: stopRequest.signal,
    startLock: { path: '', tookOver: null, release: () => {} },
  } as unknown as StartedDatabase;
  return { started, databaseStops, shutdowns, stopRequest };
}

/** The process's exit, replaced: the hand-over is seen, never performed. */
class Exited extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

beforeEach(() => {
  seen.killed.length = 0;
  seen.webThrows = null;
  seen.duringRenderer = () => {};
  vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Exited(code === undefined || code === null ? undefined : Number(code));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a start that fails once a service is started stops it, then the database @cap:installer-et-demarrer/moteur', () => {
  for (const detach of [false, true]) {
    it(`${detach ? 'detached' : 'foreground'}: the runner started, the web's start throws: the runner is stopped, the database is stopped, the web's error is thrown with the database's state`, async () => {
      const s = stage();
      seen.webThrows = new Error('SERVICE_LOG_UNAVAILABLE: web.log cannot be opened');

      const thrown = await startHoldingTheLock({ detach }, s.started).then(
        () => null,
        (e: unknown) => e,
      );

      expect({
        killed: seen.killed,
        databaseStops: s.databaseStops.length,
        message: thrown instanceof Error ? thrown.message : String(thrown),
        shutdowns: s.shutdowns,
      }).toEqual({
        killed: [4242],
        databaseStops: 1,
        message:
          'SERVICE_LOG_UNAVAILABLE: web.log cannot be opened\n  The database (pid 777) was stopped.',
        shutdowns: [],
      });
      expect(process.exit).not.toHaveBeenCalled();
    });
  }
});

describe('a detached start hands the terminal back only when no stop was asked @cap:installer-et-demarrer/moteur', () => {
  it('no stop asked: the stage hands over, exit 0', async () => {
    const s = stage();

    const thrown = await startHoldingTheLock({ detach: true }, s.started).then(
      () => null,
      (e: unknown) => e,
    );

    expect({
      exit: thrown instanceof Exited ? thrown.code : thrown,
      shutdowns: s.shutdowns,
      killed: seen.killed,
    }).toEqual({ exit: 0, shutdowns: [], killed: [] });
  });

  it("a stop asked during the page renderer's wait (a signal then): no hand-over, the stage ends through shutdown", async () => {
    const s = stage();
    // What a stop signal does at that moment: `shutdown` begins, and the
    // first thing it does is abort the start's stop request.
    seen.duringRenderer = () => {
      s.stopRequest.abort();
      void s.started.shutdown('SIGINT');
    };

    const thrown = await startHoldingTheLock({ detach: true }, s.started).then(
      () => null,
      (e: unknown) => e,
    );

    expect({ thrown, shutdowns: s.shutdowns }).toEqual({
      thrown: null,
      shutdowns: ['SIGINT', 'signal'],
    });
    expect(process.exit).not.toHaveBeenCalled();
  });
});
