// stop-signals.test.ts — the signals that stop a foreground `up`, and what it
// says once its database's stop has answered.

import { describe, expect, it } from 'vitest';
import { describeStopResult, type StopResult } from '../lib/postgres.ts';
import {
  DATABASE_LEFT_LINE,
  DETACHED_START_STOPPED_LINE,
  shutdownReport,
  STOP_SIGNALS,
  STOPPED_LINE,
  stopSignalsOf,
} from '../lib/stop-signals.ts';

describe('the signals that stop up @cap:installer-et-demarrer/moteur', () => {
  it('Ctrl+C, a supervisor, a hang-up everywhere; Ctrl+Break on Windows', () => {
    expect([...STOP_SIGNALS.posix].sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM']);
    expect([...STOP_SIGNALS.win32].sort()).toEqual(['SIGBREAK', 'SIGHUP', 'SIGINT', 'SIGTERM']);
    expect(stopSignalsOf('win32')).toBe(STOP_SIGNALS.win32);
    for (const platform of ['linux', 'darwin', 'freebsd'] as const) {
      expect(stopSignalsOf(platform)).toBe(STOP_SIGNALS.posix);
    }
  });
});

describe('what a stopping up says about its database @cap:installer-et-demarrer/moteur', () => {
  const DIR = '/home/u/.nodalai/pg-data';

  it('stopped or absent: the state, then "Stopped. Goodbye!", nothing on stderr', () => {
    const settled: StopResult[] = [
      { state: 'stopped', pid: 12 },
      { state: 'absent', detail: 'no postmaster claims x' },
    ];
    for (const r of settled) {
      expect(shutdownReport(DIR, r, 4_200, 'foreground')).toEqual({
        log: `state=${r.state} budgetMs=4200`,
        stdout: [
          { tone: 'gray', text: describeStopResult(r) },
          { tone: 'green', text: 'Stopped. Goodbye!' },
        ],
        stderr: [],
        exitCode: 0,
      });
    }
  });

  it('every other state: no "Goodbye", a last line naming `nodal-agents down`, on stdout AND stderr, with the folder and the pid', () => {
    const left: StopResult[] = [
      { state: 'still-running', pid: 12, budgetMs: 0 },
      { state: 'unknown', pid: null, reason: 'table unreadable', stopRequested: true },
      { state: 'refused', pid: 12, code: 'PG_CTL_REFUSED', detail: 'pg_ctl stop exited 1' },
    ];
    for (const r of left) {
      const report = shutdownReport(DIR, r, 0, 'foreground');
      const pid = 'pid' in r && r.pid !== null ? String(r.pid) : 'unread';
      const line =
        `DATABASE_LEFT_RUNNING dataDir=${DIR} pid=${pid}: ${describeStopResult(r)} ` +
        'Nodal-Agents stopped, but not its database: run `nodal-agents down` to stop it.';
      expect(report, r.state).toEqual({
        log: `state=${r.state} budgetMs=0 ${line}`,
        stdout: [
          { tone: 'yellow', text: describeStopResult(r) },
          { tone: 'yellow', text: DATABASE_LEFT_LINE },
        ],
        stderr: [line],
        exitCode: 0,
      });
      expect(JSON.stringify(report)).not.toContain(STOPPED_LINE);
    }
  });
});

// `up` exits 0 when it did what it was asked. Detached, it was asked to start
// the stack and hand the terminal back; it stops only before the hand-over, so
// every stop of a detached `up` is a start that did not happen: exit 1, said,
// whatever the database was left as. A foreground stop was asked for: exit 0,
// whatever the database was left as (the two cases above).
describe('how a stopping up exits @cap:installer-et-demarrer/moteur', () => {
  const DIR = '/home/u/.nodalai/pg-data';
  const every: StopResult[] = [
    { state: 'stopped', pid: 12 },
    { state: 'absent', detail: 'no postmaster claims x' },
    { state: 'still-running', pid: 12, budgetMs: 0 },
    { state: 'unknown', pid: null, reason: 'table unreadable', stopRequested: true },
    { state: 'refused', pid: 12, code: 'PG_CTL_REFUSED', detail: 'pg_ctl stop exited 1' },
  ];

  it('detached: exit 1 whatever the database was left as, the start said stopped on stderr and in the log, the rest as in the foreground', () => {
    for (const r of every) {
      const foreground = shutdownReport(DIR, r, 300, 'foreground');
      const detached = shutdownReport(DIR, r, 300, 'detached');
      expect(detached, r.state).toEqual({
        log: `${foreground.log} ${DETACHED_START_STOPPED_LINE}`,
        stdout: foreground.stdout,
        stderr: [...foreground.stderr, DETACHED_START_STOPPED_LINE],
        exitCode: 1,
      });
    }
  });

  it('foreground: exit 0 whatever the database was left as, and nothing says the start was stopped', () => {
    for (const r of every) {
      const report = shutdownReport(DIR, r, 300, 'foreground');
      expect(report.exitCode, r.state).toBe(0);
      expect(JSON.stringify(report), r.state).not.toContain('DETACHED_START_STOPPED');
    }
  });
});
