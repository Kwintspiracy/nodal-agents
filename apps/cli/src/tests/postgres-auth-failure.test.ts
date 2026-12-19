// postgres-auth-failure.test.ts — a wrong password is told apart from a
// database that is not answering yet.
//
// Found in the review of PR #114 (2026-09-16): a refusal that no amount of
// waiting can fix looked exactly like a cluster still starting. So the error
// is CLASSIFIED. SQLSTATE class 28 is `invalid_authorization_specification` —
// 28000, and 28P01 for a bad password. `ensureRolePassword` reads it to know
// whether the role refused the password it was given. The wait it first
// served is gone: pg_ctl now says when the server is ready (#1263).

import { describe, it, expect } from 'vitest';
import { isPostgresAuthFailure } from '../lib/postgres.ts';

/** An error exactly as `pg` raises it: a message plus a SQLSTATE `code`. */
function pgError(code: string, message = 'refused'): Error {
  return Object.assign(new Error(message), { code });
}

describe('isPostgresAuthFailure @cap:installer-et-demarrer/moteur', () => {
  it('recognises the two SQLSTATE codes a wrong password produces', () => {
    expect(isPostgresAuthFailure(pgError('28P01', 'password authentication failed'))).toBe(true);
    expect(isPostgresAuthFailure(pgError('28000', 'no pg_hba.conf entry'))).toBe(true);
  });

  it('leaves everything a cluster still starting can throw as a RETRY', () => {
    // ECONNREFUSED is the ordinary shape of "not listening yet", and 57P03
    // (cannot_connect_now) is the postmaster saying so in SQL. Treating either
    // as fatal would turn a slow boot into a failed one.
    expect(isPostgresAuthFailure(pgError('ECONNREFUSED'))).toBe(false);
    expect(isPostgresAuthFailure(pgError('57P03'))).toBe(false);
    expect(isPostgresAuthFailure(new Error('socket hang up'))).toBe(false);
    expect(isPostgresAuthFailure(undefined)).toBe(false);
    expect(isPostgresAuthFailure(null)).toBe(false);
    // Not a class-28 code, merely a string that starts with one.
    expect(isPostgresAuthFailure(pgError('28'))).toBe(false);
  });
});
