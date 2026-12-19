// The condition under which a test may stop the cluster under its `up`
// launchers (`cutDue`, used by `runUpsOnce` in postgres-password.pg.test.ts):
// never while a launcher has neither said its database is ready nor ended.
import { describe, expect, it } from 'vitest';
import { CUT_AFTER_READY_MS, cutDue } from './launcher-race-cut.ts';

const ready = { ready: true, ended: false };
const ended = { ready: false, ended: true };
const starting = { ready: false, ended: false };

describe('cutDue', () => {
  it('not while a launcher has neither said ready nor ended, whatever else holds', () => {
    for (const launchers of [[ready, starting], [starting, ready], [ended, starting], [starting]]) {
      expect(cutDue({ reached: true, readySince: 0, now: 60_000, launchers })).toBe(false);
      expect(cutDue({ reached: false, readySince: 0, now: 60_000, launchers })).toBe(false);
    }
  });

  it("once the case's condition holds and every launcher is ready or ended, one of them ready", () => {
    for (const launchers of [[ready], [ready, ended], [ended, ready], [ready, ready]]) {
      expect(cutDue({ reached: true, readySince: 0, now: 0, launchers })).toBe(true);
    }
    // Held, but no launcher ever said ready: nothing started to cut.
    expect(cutDue({ reached: true, readySince: null, now: 0, launchers: [ended, ended] })).toBe(
      false,
    );
  });

  it("without the case's condition, two seconds after the first ready line, never before", () => {
    const launchers = [ready, ended];
    expect(cutDue({ reached: false, readySince: 0, now: CUT_AFTER_READY_MS, launchers })).toBe(
      false,
    );
    expect(cutDue({ reached: false, readySince: 0, now: CUT_AFTER_READY_MS + 1, launchers })).toBe(
      true,
    );
    expect(cutDue({ reached: false, readySince: null, now: 60_000, launchers: [ended] })).toBe(
      false,
    );
  });
});
