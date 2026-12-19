// process-tree.test.ts — the one parentage rule (#844), on synthetic tables:
// a child names its parent's pid AND was created no earlier than it.

import { describe, expect, it } from 'vitest';
import { creationInstant, descendantsOf, descends, type ProcessLink } from '../process-tree';

interface Row extends ProcessLink {
  readonly name: string;
}

function table(...rows: Row[]): Map<number, Row> {
  return new Map(rows.map((r) => [r.pid, r]));
}

const pids = (rows: readonly Row[]): number[] => rows.map((r) => r.pid).sort((a, b) => a - b);

describe('descends @cap:installer-et-demarrer/moteur', () => {
  it('keeps a real child, created after its parent', () => {
    expect(descends({ pid: 10, startedAt: 100 }, { pid: 20, ppid: 10, startedAt: 150 })).toBe(true);
  });

  it('keeps a child created at the same instant as its parent', () => {
    expect(descends({ pid: 10, startedAt: 100 }, { pid: 20, ppid: 10, startedAt: 100 })).toBe(true);
  });

  it('refuses a "parent" created after the child: a later holder of the number', () => {
    expect(descends({ pid: 10, startedAt: 200 }, { pid: 20, ppid: 10, startedAt: 150 })).toBe(
      false,
    );
  });

  it('refuses a link with no date on the parent side', () => {
    expect(descends({ pid: 10 }, { pid: 20, ppid: 10, startedAt: 150 })).toBe(false);
  });

  it('refuses a link with no date on the child side', () => {
    expect(descends({ pid: 10, startedAt: 100 }, { pid: 20, ppid: 10 })).toBe(false);
  });

  it('refuses a child that names another pid, and a row that names itself', () => {
    expect(descends({ pid: 10, startedAt: 100 }, { pid: 20, ppid: 11, startedAt: 150 })).toBe(
      false,
    );
    expect(descends({ pid: 10, startedAt: 100 }, { pid: 10, ppid: 10, startedAt: 150 })).toBe(
      false,
    );
  });

  it('compares Windows ticks exactly, past what a JavaScript number holds', () => {
    // 18 digits: two ticks one apart read as the SAME number once converted,
    // so a Number comparison would let the older row through as a child.
    const parent = { pid: 10, startedAt: '639330066586561081' };
    const child = { pid: 20, ppid: 10, startedAt: '639330066586561080' };
    expect(Number(parent.startedAt)).toBe(Number(child.startedAt));
    expect(descends(parent, child)).toBe(false);
    expect(descends(parent, { ...child, startedAt: '639330066586561081' })).toBe(true);
  });
});

describe('creationInstant @cap:installer-et-demarrer/moteur', () => {
  it('reads ticks, milliseconds and BigInt, and nothing else', () => {
    expect(creationInstant('639330066586561080')).toBe(639330066586561080n);
    expect(creationInstant(1_766_200_000_000)).toBe(1_766_200_000_000n);
    expect(creationInstant(42n)).toBe(42n);
    for (const none of [undefined, '', '0', 0, 0n, -5, 1.5, Number.NaN, '12a', ' 12', '-3']) {
      expect(creationInstant(none as ProcessLink['startedAt'])).toBeUndefined();
    }
  });
});

describe('descendantsOf @cap:installer-et-demarrer/moteur', () => {
  it('walks a real tree at every depth, the root excluded', () => {
    const t = table(
      { pid: 10, ppid: 1, startedAt: 100, name: 'node.exe' },
      { pid: 20, ppid: 10, startedAt: 110, name: 'cmd.exe' },
      { pid: 30, ppid: 20, startedAt: 120, name: 'node.exe' },
      { pid: 40, ppid: 30, startedAt: 120, name: 'node.exe' },
      { pid: 50, ppid: 7, startedAt: 130, name: 'chrome.exe' },
    );
    expect(pids(descendantsOf(t, 10))).toEqual([20, 30, 40]);
  });

  it('leaves out the strangers that name a reused root pid: the runner measure', () => {
    // The service got number 10 after the smss instance that created csrss
    // and winlogon had exited; both still name 10, and both are older.
    const t = table(
      { pid: 10, ppid: 1, startedAt: 5_000, name: 'node.exe' },
      { pid: 20, ppid: 10, startedAt: 6_000, name: 'cmd.exe' },
      { pid: 31, ppid: 10, startedAt: 900, name: 'csrss.exe' },
      { pid: 32, ppid: 10, startedAt: 901, name: 'winlogon.exe' },
      { pid: 33, ppid: 32, startedAt: 950, name: 'dwm.exe' },
    );
    expect(pids(descendantsOf(t, 10))).toEqual([20]);
  });

  it('leaves out a stranger reached through a reused INNER pid, and what it created', () => {
    // 20 is ours. A stranger created by an earlier holder of 20 is older than
    // ours; its own child is younger than ours, and reached only through it.
    const t = table(
      { pid: 10, ppid: 1, startedAt: 1_000, name: 'node.exe' },
      { pid: 20, ppid: 10, startedAt: 2_000, name: 'cmd.exe' },
      { pid: 60, ppid: 20, startedAt: 1_500, name: 'chrome.exe' },
      { pid: 61, ppid: 60, startedAt: 2_500, name: 'chrome.exe' },
    );
    expect(pids(descendantsOf(t, 10))).toEqual([20]);
  });

  it('follows two chained reuses no further than the first refused link', () => {
    // 20 names 10 but is older than 10; 30 names 20 and is younger than both.
    // Reaching 30 needs the 10 → 20 link, which the rule refuses.
    const t = table(
      { pid: 10, ppid: 1, startedAt: 3_000, name: 'node.exe' },
      { pid: 20, ppid: 10, startedAt: 2_000, name: 'svchost.exe' },
      { pid: 30, ppid: 20, startedAt: 4_000, name: 'svchost.exe' },
    );
    expect(descendantsOf(t, 10)).toEqual([]);
  });

  it('ends on a table whose parent pids form a loop', () => {
    const t = table(
      { pid: 10, ppid: 30, startedAt: 100, name: 'a' },
      { pid: 20, ppid: 10, startedAt: 100, name: 'b' },
      { pid: 30, ppid: 20, startedAt: 100, name: 'c' },
    );
    expect(pids(descendantsOf(t, 10))).toEqual([20, 30]);
  });

  it('finds nothing from a root the table does not list, or lists without a date', () => {
    const child: Row = { pid: 20, ppid: 10, startedAt: 150, name: 'node.exe' };
    expect(descendantsOf(table(child), 10)).toEqual([]);
    expect(descendantsOf(table({ pid: 10, ppid: 1, name: 'node.exe' }, child), 10)).toEqual([]);
  });

  it('walks from a root that has exited, on the date the caller holds for it', () => {
    // 10 is gone from the table. 20 and 21 are its children; 30 is a stranger
    // created by an earlier holder of 10, before ours existed.
    const t = table(
      { pid: 20, ppid: 10, startedAt: 1_100, name: 'node.exe' },
      { pid: 21, ppid: 20, startedAt: 1_200, name: 'node.exe' },
      { pid: 30, ppid: 10, startedAt: 900, name: 'svchost.exe' },
    );
    expect(pids(descendantsOf(t, { pid: 10, startedAt: 1_000 }))).toEqual([20, 21]);
    expect(descendantsOf(t, { pid: 10 })).toEqual([]);
  });

  it('skips an undated row without losing the dated rows beside it', () => {
    const t = table(
      { pid: 10, ppid: 1, startedAt: 100, name: 'node.exe' },
      { pid: 20, ppid: 10, name: 'unknown' },
      { pid: 21, ppid: 10, startedAt: 101, name: 'node.exe' },
    );
    expect(pids(descendantsOf(t, 10))).toEqual([21]);
  });
});
