// sandbox-limits.test.ts — la table des limites du bac à sable (#1243) : chaque
// code est classé, par construction, et un code inconnu est une faiblesse.

import { describe, it, expect } from 'vitest';
import {
  SANDBOX_LIMITS,
  SANDBOX_WEAKNESS_CODES,
  isSandboxWeakness,
  sandboxLimit,
  sandboxLimitClass,
} from '../sandbox-settings';

describe('SANDBOX_LIMITS — every limit code is classified, an unknown one is a weakness @cap:executer-une-commande/moteur', () => {
  it('a limit is made from a code of the table only', () => {
    expect(sandboxLimit('SANDBOX_EGRESS_OPEN', 'seen')).toBe('SANDBOX_EGRESS_OPEN: seen');
    // @ts-expect-error a code the table does not classify does not compile
    expect(sandboxLimit('SANDBOX_NOT_IN_THE_TABLE', 'seen')).toBe('SANDBOX_NOT_IN_THE_TABLE: seen');
  });

  it('the weaknesses, in the order of the table; each names the line of the perimeter it contradicts', () => {
    expect(SANDBOX_WEAKNESS_CODES).toEqual([
      'SANDBOX_EGRESS_OPEN',
      'SANDBOX_EGRESS_UNVERIFIED',
      'SANDBOX_NODAL_SECRETS_READABLE',
      'SANDBOX_NODAL_SECRETS_UNVERIFIED',
      'SANDBOX_DATABASE_PASSWORD_KNOWN',
      'SANDBOX_DATABASE_PASSWORD_UNVERIFIED',
    ]);
    expect(
      Object.entries(SANDBOX_LIMITS)
        .filter(([, c]) => c.kind === 'weakness')
        .map(([code, c]) => [code, 'contradicts' in c ? c.contradicts : null]),
    ).toEqual([
      ['SANDBOX_EGRESS_OPEN', 'network'],
      ['SANDBOX_EGRESS_UNVERIFIED', 'network'],
      ['SANDBOX_NODAL_SECRETS_READABLE', 'read'],
      ['SANDBOX_NODAL_SECRETS_UNVERIFIED', 'read'],
      ['SANDBOX_DATABASE_PASSWORD_KNOWN', 'read'],
      ['SANDBOX_DATABASE_PASSWORD_UNVERIFIED', 'read'],
    ]);
  });

  it('a limit of operation is not a weakness; a code this version does not know IS one, with no line named', () => {
    expect(isSandboxWeakness('SANDBOX_NETWORK_SERVER_UNVERIFIED: x')).toBe(false);
    expect(isSandboxWeakness('SANDBOX_DATA_DIR_NEW_CHILD')).toBe(false);
    expect(isSandboxWeakness('SANDBOX_DATABASE_PASSWORD_UNVERIFIED: x')).toBe(true);
    expect(isSandboxWeakness('SANDBOX_SOMETHING_NEW: x')).toBe(true);
    expect(sandboxLimitClass('SANDBOX_SOMETHING_NEW: x')).toEqual({
      kind: 'weakness',
      unknown: true,
    });
  });
});
