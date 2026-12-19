// foreground-stop.test.ts — `up` in the foreground, stopped: the record of the
// processes never cuts the teardown short.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopForeground, type ForegroundStopSteps } from '../lib/foreground-stop.ts';
import type { ProcessRecord } from '../lib/processes.ts';

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  const keep = (...args: unknown[]): void => {
    printed.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
});
afterEach(() => vi.restoreAllMocks());

const WORKER: ProcessRecord = { pid: 4242, name: 'next-server' } as ProcessRecord;

/** The steps, each writing what it did into `done`; `fail` names those that throw. */
function steps(done: string[], fail: { read?: Error; clear?: Error } = {}): ForegroundStopSteps {
  return {
    logEvent: (detail) => {
      done.push(`logged: ${detail}`);
    },
    recordPath: 'X',
    readRecorded: () => {
      if (fail.read) throw fail.read;
      done.push('read');
      return [WORKER];
    },
    stopHeld: async () => {
      done.push('held stopped');
    },
    sweep: async (recorded) => {
      done.push(`swept ${recorded.map((r) => r.pid).join(',') || 'nothing'}`);
      return recorded;
    },
    stopDatabase: async () => {
      done.push('database stopped');
    },
    clearRecord: () => {
      if (fail.clear) throw fail.clear;
      done.push('record cleared');
    },
  };
}

describe('up in the foreground, stopped @cap:installer-et-demarrer/moteur', () => {
  it('stops everything in reverse order of start and clears the record', async () => {
    const done: string[] = [];
    expect(await stopForeground(steps(done))).toBe(0);
    expect(done).toEqual([
      'read',
      'held stopped',
      'swept 4242',
      'database stopped',
      'record cleared',
    ]);
    expect(printed.at(-1)).toContain('Stopped. Goodbye!');
  });

  // The record could not be read, so nothing it lists was swept: the sentence
  // says only what this stop did, never that everything it names is stopped.
  it('a record that cannot be read, then cannot be cleared: both said, and nothing claimed of what the record lists', async () => {
    const done: string[] = [];
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const code = await stopForeground(
      steps(done, {
        read: new Error('The record of the processes at X cannot be read: EACCES'),
        clear: new Error('The record of the processes at X could not be written: EACCES'),
      }),
    );
    expect(done.slice(0, 3)).toEqual(['held stopped', 'swept nothing', 'database stopped']);
    const err = errors.join('\n');
    expect(err).toContain('cannot be read: EACCES');
    expect(err).toContain('could not be written: EACCES');
    expect(err).toContain(
      'Nodal asked what this process started to stop, but X still lists the processes of this run.',
    );
    expect(err).not.toMatch(/every process|was stopped|were stopped/i);
    expect(done.at(-1)).not.toMatch(/every process|was stopped|were stopped/i);
    expect(code).toBe(0);
  });

  it('a record that cannot be read is said, and the database is still stopped', async () => {
    const done: string[] = [];
    const code = await stopForeground(
      steps(done, { read: new Error('The record of the processes at X cannot be read: EACCES') }),
    );
    expect(done).toEqual(['held stopped', 'swept nothing', 'database stopped', 'record cleared']);
    expect(printed.join('\n')).toContain('The record of the processes at X cannot be read: EACCES');
    expect(code).toBe(0);
  });

  // Exit code 0, because the starts Nodal installs restart `up` on a failure
  // (foreground-stop.ts, header): everything WAS stopped, as asked.
  it('a record that cannot be written: said on stderr and in the launcher log, after the other steps; exit code 0', async () => {
    const done: string[] = [];
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const code = await stopForeground(
      steps(done, {
        clear: new Error('The record of the processes at X could not be written: ENOSPC'),
      }),
    );
    expect(done.slice(0, 4)).toEqual(['read', 'held stopped', 'swept 4242', 'database stopped']);
    expect(done.slice(4)).toEqual([
      'logged: the record of the processes was not cleared: The record of the processes at X ' +
        'could not be written: ENOSPC Nodal asked what this process started to stop, but X still ' +
        'lists the processes of this run. Delete it once none of them is running.',
    ]);
    const err = errors.join('\n');
    expect(err).toContain('could not be written: ENOSPC');
    expect(err).toContain(
      'The record of the processes was not cleared. Nodal asked what this process started to stop, but X still lists the processes of this run.',
    );
    expect(printed.join('\n')).not.toContain('Goodbye');
    expect(code).toBe(0);
  });
});

describe('up in the foreground, stopped: the exit code the process ends with @cap:installer-et-demarrer/moteur', () => {
  const cliDir = fileURLToPath(new URL('../..', import.meta.url));
  const fixture = fileURLToPath(
    new URL('./fixtures/foreground-stop-exit.fixture.ts', import.meta.url),
  );
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nodal-fg-stop-'));
    mkdirSync(join(home, 'logs'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function run(
    mode: 'clearable' | 'unclearable',
  ): Promise<{ code: number | null; stderr: string }> {
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, mode], {
      cwd: cliDir,
      env: { ...process.env, NODALAI_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    child.stdout.resume();
    return new Promise((resolve) => child.once('exit', (code) => resolve({ code, stderr })));
  }

  it('the record cannot be cleared: the process exits 0, said on stderr and in the launcher log', async () => {
    const { code, stderr } = await run('unclearable');
    expect(stderr).toContain('The record of the processes was not cleared.');
    expect(code).toBe(0);
    expect(readFileSync(join(home, 'logs', 'launcher.log'), 'utf-8')).toMatch(
      / record-not-cleared the record of the processes was not cleared: The record of the processes at X could not be written: EACCES Nodal asked what this process started to stop, but X still lists the processes of this run\./,
    );
  }, 60_000);

  it('the record cleared: the process exits 0, and the launcher log says nothing of a record', async () => {
    const { code } = await run('clearable');
    expect(code).toBe(0);
    let log = '';
    try {
      log = readFileSync(join(home, 'logs', 'launcher.log'), 'utf-8');
    } catch {
      log = '';
    }
    expect(log).not.toContain('record-not-cleared');
  }, 60_000);
});
