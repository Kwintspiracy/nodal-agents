// stop-signals.test.ts — the signals that stop a foreground `up`, and what it
// says about its database.

import { describe, expect, it } from 'vitest';
import { describeStopResult, type StopResult } from '../lib/postgres.ts';
import { reportShutdownDatabase, STOP_SIGNALS } from '../lib/stop-signals.ts';

describe('the signals that stop up @cap:installer-et-demarrer/moteur', () => {
  it('Ctrl+C, a supervisor, a hang-up everywhere; Ctrl+Break on Windows', () => {
    expect([...STOP_SIGNALS.posix].sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM']);
    expect([...STOP_SIGNALS.win32].sort()).toEqual(['SIGBREAK', 'SIGHUP', 'SIGINT', 'SIGTERM']);
  });
});

describe('what a stopping up says about its database @cap:installer-et-demarrer/moteur', () => {
  const said = (r: StopResult): { stderr: string[]; log: string[] } => {
    const out = { stderr: [] as string[], log: [] as string[] };
    reportShutdownDatabase('/home/u/.nodalai/pg-data', r, 4_200, {
      stderr: (l) => out.stderr.push(l),
      log: (d) => out.log.push(d),
    });
    return out;
  };

  it('stopped or absent: logged with its budget, nothing on stderr', () => {
    expect(said({ state: 'stopped', pid: 12 })).toEqual({
      stderr: [],
      log: ['state=stopped budgetMs=4200'],
    });
    expect(said({ state: 'absent', detail: 'no postmaster claims x' })).toEqual({
      stderr: [],
      log: ['state=absent budgetMs=4200'],
    });
  });

  it('every other result: the data directory, the pid when read, and the command that stops it, on stderr AND in the log', () => {
    const left: StopResult[] = [
      { state: 'still-running', pid: 12, budgetMs: 4_200 },
      { state: 'unknown', pid: null, reason: 'table unreadable', stopRequested: true },
      { state: 'refused', pid: 12, code: 'PG_CTL_REFUSED', detail: 'pg_ctl stop exited 1' },
    ];
    for (const r of left) {
      const out = said(r);
      const pid = 'pid' in r && r.pid !== null ? String(r.pid) : 'unread';
      const line =
        `DATABASE_LEFT_RUNNING dataDir=/home/u/.nodalai/pg-data pid=${pid}: ` +
        `${describeStopResult(r)} Run \`nodal-agents down\` to stop it.`;
      expect(out.stderr).toEqual([line]);
      expect(out.log).toEqual([`state=${r.state} budgetMs=4200 ${line}`]);
    }
  });
});
