// pid-record-identity.test.ts — a service is on record WITH its identity, from
// the moment it is spawned (#767).
//
// The defect. `up` wrote `{ runner, web }` as bare numbers right after the
// spawn, and the identity (creation tick + executable name) arrived only after
// the health checks, one PowerShell enumeration later. A `down` run the moment
// the web answered — `scripts/smoke-pack.mjs` does exactly that — read bare
// numbers and refused, correctly, to stop its own stack:
// `KILL_REFUSED code=IDENTITY_NOT_RECORDED`. The refusal is right (it guards
// against a recycled pid); the WRITER was wrong, so the writer is what changes:
// `recordServiceTree` is the only function that records a start, and `up` calls
// it at the spawn.
//
// The process table is mocked at the `execa` boundary (as in
// kill-tree-refusal.test.ts), so the Linux CI job runs every case. The pid file
// is a REAL file under a temp NODALAI_HOME and is read back from disk: the
// assertions are on what `down` would find there, never on how often a function
// was called.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// PID_DIR is computed when config.ts loads; the home must exist before any
// import. Never the owner's `~/.nodalai`.
const home = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-pid-identity-'));
  fs.mkdirSync(path.join(dir, 'pids'), { recursive: true });
  process.env['NODALAI_HOME'] = dir;
  return dir;
});

vi.mock('execa', () => ({ execa: vi.fn() }));

import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import {
  clearPids,
  pidsOwnedByRecord,
  readPids,
  recordServiceTree,
  recordedRoot,
  retainPids,
} from '../lib/processes.ts';
import { confirmRecordedPid } from '../lib/pid-confirm.ts';

const mockExeca = vi.mocked(execa);

const RUNNER = 4_001;
const WEB = 4_002;
const RUNNER_TICK = '638100000000000001';
const WEB_TICK = '638100000000000002';
const CHILD = 4_003;

let originalPlatform: PropertyDescriptor | undefined;

/** The table `up` would read right after the spawn: both roots, one child. */
const spawnTimeRows = [
  `${RUNNER}|1|${RUNNER_TICK}|node.exe`,
  `${WEB}|1|${WEB_TICK}|cmd.exe`,
  `${CHILD}|${WEB}|638100000000000003|node.exe`,
];

function tableAnswers(rows: string[]): void {
  mockExeca.mockImplementation(((file: string) => {
    if (file === 'powershell') {
      return Promise.resolve({
        stdout: rows.join('\r\n'),
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });
    }
    return Promise.resolve({ stdout: '', stderr: '', exitCode: 0, timedOut: false });
  }) as unknown as typeof execa);
}

function tableDown(): void {
  mockExeca.mockImplementation((() =>
    Promise.resolve({
      stdout: '',
      stderr: 'access denied',
      exitCode: 1,
      timedOut: false,
    })) as unknown as typeof execa);
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  clearPids();
  // The table-read warning goes to stderr; this file reads it, never shows it.
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('recording a start @cap:installer-et-demarrer/moteur', () => {
  it('writes the creation tick and executable name of runner AND web, with the pids', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);

    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome).toEqual({
      identified: [RUNNER, WEB],
      unidentified: [],
      tableAvailable: true,
    });
    // What `down` finds on disk — not what the function returned.
    const onDisk = readPids();
    expect(onDisk?.runner).toBe(RUNNER);
    expect(onDisk?.web).toBe(WEB);
    expect(recordedRoot(onDisk, RUNNER)).toEqual({
      pid: RUNNER,
      startedAt: RUNNER_TICK,
      name: 'node.exe',
    });
    expect(recordedRoot(onDisk, WEB)).toEqual({
      pid: WEB,
      startedAt: WEB_TICK,
      name: 'cmd.exe',
    });
    expect(onDisk?.children?.map((c) => c.pid)).toEqual([CHILD]);
  });

  it('what it wrote is what makes `down` allowed to stop them', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });
    const onDisk = readPids();

    for (const [pid, tick, name] of [
      [RUNNER, RUNNER_TICK, 'node.exe'],
      [WEB, WEB_TICK, 'cmd.exe'],
    ] as const) {
      const verdict = confirmRecordedPid({
        recorded: recordedRoot(onDisk, pid),
        live: { pid, startedAt: tick, name },
        tableRead: true,
        ownedPostgresPids: new Set(),
      });
      expect(verdict).toEqual({ killable: true });
    }
  });

  it('a pid recorded as a bare number is still refused — the refusal is untouched', () => {
    // The shape a pid file had before #767, and the shape of an old install.
    const verdict = confirmRecordedPid({
      recorded: recordedRoot({ runner: RUNNER, web: WEB }, RUNNER),
      live: { pid: RUNNER, startedAt: RUNNER_TICK, name: 'node.exe' },
      tableRead: true,
      ownedPostgresPids: new Set(),
    });
    expect(verdict).toMatchObject({ killable: false, code: 'IDENTITY_NOT_RECORDED' });
  });

  it('refreshing after the health check completes the tree and keeps the identities', async () => {
    setPlatform('win32');
    // Right after the spawn only the roots exist...
    tableAnswers(spawnTimeRows.slice(0, 2));
    await recordServiceTree({ runner: RUNNER, web: WEB });
    expect(readPids()?.children).toEqual([]);
    // ...once healthy the child is there, and the same writer records it.
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });
    const onDisk = readPids();
    expect(onDisk?.children?.map((c) => c.pid)).toEqual([CHILD]);
    expect(recordedRoot(onDisk, RUNNER).startedAt).toBe(RUNNER_TICK);
  });

  it('an unreadable table is reported, and the pids are still written for `down` to refuse by name', async () => {
    setPlatform('win32');
    tableDown();

    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome).toEqual({
      identified: [],
      unidentified: [RUNNER, WEB],
      tableAvailable: true,
    });
    const onDisk = readPids();
    expect(onDisk?.runner).toBe(RUNNER);
    expect(onDisk?.web).toBe(WEB);
    expect(onDisk?.roots ?? []).toEqual([]);
  });

  it('a failed refresh never erases the identities a good reading wrote', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    tableDown();
    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome.unidentified).toEqual([]);
    expect(recordedRoot(readPids(), RUNNER)).toEqual({
      pid: RUNNER,
      startedAt: RUNNER_TICK,
      name: 'node.exe',
    });
    expect(recordedRoot(readPids(), WEB).startedAt).toBe(WEB_TICK);
  });

  it('a root the table does not list is reported as unidentified, the other one is not', async () => {
    setPlatform('win32');
    tableAnswers([`${RUNNER}|1|${RUNNER_TICK}|node.exe`]);

    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome.identified).toEqual([RUNNER]);
    expect(outcome.unidentified).toEqual([WEB]);
    expect(recordedRoot(readPids(), WEB)).toEqual({ pid: WEB });
  });

  it('a PARTIAL refresh keeps the identity of the root the new reading does not list', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    // Non-empty, but the runner is missing from it.
    tableAnswers([`${WEB}|1|${WEB_TICK}|cmd.exe`]);
    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome.unidentified).toEqual([]);
    expect(recordedRoot(readPids(), RUNNER)).toEqual({
      pid: RUNNER,
      startedAt: RUNNER_TICK,
      name: 'node.exe',
    });
    expect(recordedRoot(readPids(), WEB).startedAt).toBe(WEB_TICK);
  });

  it('an EMPTY refresh keeps the root that was identified and reports only the one that never was', async () => {
    setPlatform('win32');
    // Spawn time: only the runner is in the table.
    tableAnswers([`${RUNNER}|1|${RUNNER_TICK}|node.exe`]);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    tableDown();
    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome).toEqual({
      identified: [RUNNER],
      unidentified: [WEB],
      tableAvailable: true,
    });
    expect(recordedRoot(readPids(), RUNNER).startedAt).toBe(RUNNER_TICK);
    expect(recordedRoot(readPids(), WEB)).toEqual({ pid: WEB });
  });

  it('a new reading replaces an identity only with one for the SAME pid', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    const NEWER = '638100000000009999';
    tableAnswers([`${RUNNER}|1|${NEWER}|node.exe`, `${WEB}|1|${WEB_TICK}|cmd.exe`]);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(recordedRoot(readPids(), RUNNER).startedAt).toBe(NEWER);
    expect(recordedRoot(readPids(), WEB).startedAt).toBe(WEB_TICK);
  });

  it('a pid file left by ANOTHER start lends no identity and no children', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });

    // A new start: different pids, and the OS does not answer.
    tableDown();
    const outcome = await recordServiceTree({ runner: RUNNER + 100, web: WEB + 100 });

    expect(outcome.identified).toEqual([]);
    expect(outcome.unidentified).toEqual([RUNNER + 100, WEB + 100]);
    expect(readPids()?.roots ?? []).toEqual([]);
    expect(readPids()?.children ?? []).toEqual([]);
  });

  it('off Windows the pids are written as they are, and nothing is reported as missing', async () => {
    setPlatform('linux');

    const outcome = await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(outcome).toEqual({ identified: [], unidentified: [], tableAvailable: false });
    expect(readPids()).toEqual({ runner: RUNNER, web: WEB });
    // No process table was ever asked.
    expect(mockExeca).not.toHaveBeenCalled();
  });
});

describe("the children recorded with a start are the services' own (#844) @cap:installer-et-demarrer/moteur", () => {
  // Windows never rewrites a parent pid. A process created by an EARLIER
  // holder of the web's number still names it, and a walk by number alone
  // wrote it to processes.json as one of ours, for the next `up` or `down` to
  // sweep: the runner measure of 2026-12-20 found csrss, winlogon, fontdrvhost
  // and dwm under a service pid.
  const OLDER_THAN_WEB = '638000000000000000';
  const STRANGER = 4_010;
  const STRANGERS_CHILD = 4_011;

  it('leaves out a process older than the service it names, and what that process created', async () => {
    setPlatform('win32');
    tableAnswers([
      ...spawnTimeRows,
      `${STRANGER}|${WEB}|${OLDER_THAN_WEB}|winlogon.exe`,
      `${STRANGERS_CHILD}|${STRANGER}|638100000000000009|dwm.exe`,
    ]);

    await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(readPids()?.children?.map((c) => c.pid)).toEqual([CHILD]);
  });

  it('keeps a child created at the same tick as its service', async () => {
    setPlatform('win32');
    tableAnswers([...spawnTimeRows, `${STRANGER}|${RUNNER}|${RUNNER_TICK}|node.exe`]);

    await recordServiceTree({ runner: RUNNER, web: WEB });

    expect(
      readPids()
        ?.children?.map((c) => c.pid)
        .sort(),
    ).toEqual([CHILD, STRANGER]);
  });
});

describe('what `up` may call its own before it probes the ports (#844) @cap:installer-et-demarrer/moteur', () => {
  // A process holding one of our ports is stopped as an orphan only when it is
  // ours; anything else makes `up` refuse to start and name it. A process
  // created by an earlier holder of a recorded number is not ours, however it
  // names that number.
  const row = (pid: number, ppid: number, startedAt: string, name = 'node.exe') =>
    [pid, { pid, ppid, startedAt, name }] as const;
  const RECORD = {
    runner: RUNNER,
    web: WEB,
    roots: [
      { pid: RUNNER, ppid: 1, startedAt: RUNNER_TICK, name: 'node.exe' },
      { pid: WEB, ppid: 1, startedAt: WEB_TICK, name: 'cmd.exe' },
    ],
  };
  const OLD_STRANGER = 4_020;
  const OUR_WORKER = 4_021;

  it('a live service: its own worker is ours, an older process naming its pid is not', () => {
    const table = new Map([
      row(RUNNER, 1, RUNNER_TICK),
      row(OUR_WORKER, RUNNER, '638100000000000005'),
      row(OLD_STRANGER, RUNNER, '638000000000000000', 'httpd.exe'),
    ]);

    const owned = pidsOwnedByRecord(RECORD, table);

    expect(owned.has(OUR_WORKER)).toBe(true);
    expect(owned.has(OLD_STRANGER)).toBe(false);
  });

  it('a service that has exited: walked from its recorded tick, so its orphan is ours and the older process is not', () => {
    const table = new Map([
      row(OUR_WORKER, RUNNER, '638100000000000005'),
      row(OLD_STRANGER, RUNNER, '638000000000000000', 'httpd.exe'),
    ]);

    const owned = pidsOwnedByRecord(RECORD, table);

    expect([...owned].sort()).toEqual([RUNNER, WEB, OUR_WORKER].sort());
  });

  it('a service recorded as a bare number that has exited: nothing is walked from it', () => {
    const table = new Map([row(OUR_WORKER, RUNNER, '638100000000000005')]);

    const owned = pidsOwnedByRecord({ runner: RUNNER, web: WEB }, table);

    expect([...owned].sort()).toEqual([RUNNER, WEB].sort());
  });
});

describe('keeping the record of a stack down could not stop @cap:installer-et-demarrer/moteur', () => {
  it('retains only the pids still running, with their identity', async () => {
    setPlatform('win32');
    tableAnswers(spawnTimeRows);
    await recordServiceTree({ runner: RUNNER, web: WEB });
    const full = readPids();
    expect(full).not.toBeNull();

    retainPids(full!, new Set([WEB]));

    const kept = readPids();
    expect(kept?.runner).toBeUndefined();
    expect(kept?.web).toBe(WEB);
    expect(kept?.roots?.map((r) => r.pid)).toEqual([WEB]);
  });
});

describe('the writer of a start is one, and `up` calls it at the spawn @cap:installer-et-demarrer/moteur', () => {
  // Structural, said as such: `up` cannot be run inside a unit test (it boots a
  // database, a runner and a web). What this pins is the ORDER that closed the
  // race — the identity is recorded before the health wait, not after — and
  // that no second writer exists. The behaviour behind it is proven above and
  // in down-fresh-record.test.ts.
  const src = (rel: string): string =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

  it('no bare `writePids` exists outside processes.ts', async () => {
    const processes = await import('../lib/processes.ts');
    expect('writePids' in processes).toBe(false);
    for (const file of ['../commands/up.ts', '../commands/down.ts']) {
      expect(src(file)).not.toMatch(/writePids/);
    }
  });

  it('up records the services before it starts waiting for them to be healthy', () => {
    const up = src('../commands/up.ts');
    const firstRecord = up.indexOf('recordServiceTree(');
    const firstWait = up.indexOf('probes.waitForRunner(');
    expect(firstRecord).toBeGreaterThan(-1);
    expect(firstWait).toBeGreaterThan(-1);
    expect(firstRecord).toBeLessThan(firstWait);
  });
});
