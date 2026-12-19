// update.test.ts — unit tests for the `nodal-agents update` command.
//
// Invariant #5: assertions are on REAL behaviour — the exact command + argument
// arrays passed to execa, the call ORDER (down → install → up), printed
// messages, and exit codes. Not just call counts.
//
// execa, runDown, getInstalledVersion, and getLatestVersion are all mocked
// to keep the test hermetic (no network, no npm, no live processes).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Module mocks ──────────────────────────────────────────────────────────────
// vi.mock hoisting: these run before any imports below, so the mocked modules
// are in place when update.ts is first resolved.

vi.mock('execa', () => ({
  execa: vi.fn(),
}));

vi.mock('../commands/down.ts', () => ({
  runDown: vi.fn(),
}));

vi.mock('../lib/version.ts', () => ({
  getInstalledVersion: vi.fn(),
  getLatestVersion: vi.fn(),
}));

// The log folder of a scratch install, never the person's.
const { logDir, launch } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  return {
    logDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-update-')), 'logs'),
    // How the next launch goes: started, or ended at once with this result.
    launch: { ends: null as null | { failed: boolean; exitCode?: number; shortMessage?: string } },
  };
});
vi.mock('../lib/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/config.ts')>();
  return { ...actual, LOG_DIR: logDir };
});

// What `startOutliving` is asked to start; how it starts is outliving.test.ts's.
vi.mock('../lib/outliving.ts', () => ({
  startOutliving: vi.fn(() => {
    const ends = launch.ends;
    const result = new Promise((resolve) => {
      if (ends !== null) resolve(ends);
    });
    return Object.assign(result, {
      once: (event: string, cb: () => void) => {
        if (event === 'spawn' && ends === null) setTimeout(cb, 0);
      },
    });
  }),
}));

// ── Imports (after mocks) ─────────────────────────────────────────────────────

import { execa } from 'execa';
import { runDown } from '../commands/down.ts';
import { getInstalledVersion, getLatestVersion } from '../lib/version.ts';
import { runUpdate, UPDATE_UP_LOG } from '../commands/update.ts';
import { startOutliving } from '../lib/outliving.ts';
import { join } from 'node:path';

// ── Helpers ───────────────────────────────────────────────────────────────────

const mockExeca = vi.mocked(execa);
const mockStartOutliving = vi.mocked(startOutliving);
const mockRunDown = vi.mocked(runDown);
const mockGetInstalled = vi.mocked(getInstalledVersion);
const mockGetLatest = vi.mocked(getLatestVersion);

/** Capture console output during a test. */
function captureConsole(): {
  lines: string[];
  restore: () => void;
} {
  const lines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  return {
    lines,
    restore: () => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  launch.ends = null;
  // Default: npm install resolves cleanly; the restart starts (`launch.ends` null).
  mockExeca.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 } as unknown as Awaited<
    ReturnType<typeof execa>
  >);
  mockRunDown.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────

describe('runUpdate — version-equal path', () => {
  it('prints "already on latest" and does NOT call npm install', async () => {
    mockGetInstalled.mockReturnValue('0.2.0');
    mockGetLatest.mockResolvedValue('0.2.0');

    const { lines, restore } = captureConsole();
    try {
      await runUpdate({});
    } finally {
      restore();
    }

    // No npm install should have been called.
    const installCall = mockExeca.mock.calls.find(
      (c) => c[0] === 'npm' && Array.isArray(c[1]) && (c[1] as string[]).includes('install'),
    );
    expect(installCall).toBeUndefined();

    // runDown should not have been called either.
    expect(mockRunDown).not.toHaveBeenCalled();

    // Output must mention "already" and the version.
    const output = lines.join('\n');
    expect(output.toLowerCase()).toMatch(/already/);
    expect(output).toContain('0.2.0');
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('runUpdate — update path', () => {
  it('calls down → npm install -g nodal-agents@latest → a foreground up, in that order', async () => {
    mockGetInstalled.mockReturnValue('0.2.0');
    mockGetLatest.mockResolvedValue('0.3.0');

    const { lines, restore } = captureConsole();
    try {
      await runUpdate({});
    } finally {
      restore();
    }

    // down, then npm install, then the restart: in that order.
    const installAt = mockExeca.mock.calls.findIndex((c) => c[0] === 'npm');
    expect(mockExeca.mock.calls[installAt]![1]).toEqual(['install', '-g', 'nodal-agents@latest']);
    const order = [
      mockRunDown.mock.invocationCallOrder[0]!,
      mockExeca.mock.invocationCallOrder[installAt]!,
      mockStartOutliving.mock.invocationCallOrder[0]!,
    ];
    expect(order).toEqual([...order].sort((x, y) => x - y));

    // The restart is a FOREGROUND `up` (it watches the stack), started to
    // outlive this command, its output in the logs folder (#1274).
    expect(mockStartOutliving.mock.calls).toHaveLength(1);
    const start = mockStartOutliving.mock.calls[0]![0];
    expect(start).toMatchObject({ file: 'nodal-agents', args: ['up'] });
    expect(start.logFile).toBe(join(logDir, 'up.log'));
    expect(UPDATE_UP_LOG).toBe(join(logDir, 'up.log'));
    expect(start.env['PATH'] ?? start.env['Path']).toBe(process.env['PATH'] ?? process.env['Path']);
    expect(mockExeca.mock.calls.some((c) => c[0] === 'nodal-agents')).toBe(false);
    const output = lines.join('\n');
    expect(output).toContain('Updated to 0.3.0');
    expect(output).toContain(join(logDir, 'up.log'));
  });

  it('a restart that cannot start is said and exits non-zero, never announced as started', async () => {
    mockGetInstalled.mockReturnValue('0.2.0');
    mockGetLatest.mockResolvedValue('0.3.0');
    launch.ends = { failed: true, shortMessage: 'spawn nodal-agents ENOENT' };
    const { lines, restore } = captureConsole();
    const exitCodes: number[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCodes.push(typeof code === 'number' ? code : 0);
      throw new Error(`process.exit(${code})`);
    });
    try {
      await expect(runUpdate({})).rejects.toThrow(/process\.exit\(1\)/);
    } finally {
      exitSpy.mockRestore();
      restore();
    }
    expect(exitCodes).toEqual([1]);
    const output = lines.join('\n');
    expect(output).toContain(
      'The updated services could not be started: spawn nodal-agents ENOENT',
    );
    expect(output).not.toContain('Updated to 0.3.0');
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('runUpdate — EACCES from npm install', () => {
  it('prints actionable permission message and exits non-zero', async () => {
    mockGetInstalled.mockReturnValue('0.2.0');
    mockGetLatest.mockResolvedValue('0.3.0');

    // Simulate EACCES from the install call only.
    mockExeca.mockImplementation((cmd: string, args?: readonly string[], _opts?: object) => {
      const argList = (args ?? []) as string[];
      if (cmd === 'npm' && argList.includes('install')) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return Promise.reject(err) as unknown as ReturnType<typeof execa>;
      }
      return Promise.resolve({
        stdout: '',
        stderr: '',
        exitCode: 0,
        unref: vi.fn(),
      }) as unknown as ReturnType<typeof execa>;
    });

    const { lines, restore } = captureConsole();
    // Replace process.exit with a throwing stub so the process doesn't
    // actually exit, and collect the exit code. vi.spyOn keeps the typing
    // intact (no `any` cast) and the throw satisfies the `never` return.
    const exitCodes: number[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCodes.push(typeof code === 'number' ? code : 0);
      throw new Error(`process.exit(${code})`);
    });

    try {
      await expect(runUpdate({})).rejects.toThrow(/process\.exit\(1\)/);
    } finally {
      exitSpy.mockRestore();
      restore();
    }

    // Verify exit was called with code 1 (fail loud — invariant #4).
    expect(exitCodes).toContain(1);

    // The output must contain an actionable permission hint.
    const output = lines.join('\n').toLowerCase();
    expect(output).toMatch(/permission|privilege|elevated|administrator|sudo/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('runUpdate — --no-restart flag', () => {
  it('does NOT spawn `nodal-agents up` when noRestart is true', async () => {
    mockGetInstalled.mockReturnValue('0.2.0');
    mockGetLatest.mockResolvedValue('0.3.0');

    const { restore } = captureConsole();
    try {
      await runUpdate({ noRestart: true });
    } finally {
      restore();
    }

    // No restart at all.
    expect(mockStartOutliving).not.toHaveBeenCalled();

    // npm install should still have been called.
    const installCall = mockExeca.mock.calls.find(
      (c) => c[0] === 'npm' && Array.isArray(c[1]) && (c[1] as string[]).includes('install'),
    );
    expect(installCall).toBeDefined();
  });
});
