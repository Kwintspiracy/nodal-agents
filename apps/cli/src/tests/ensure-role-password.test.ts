// ensure-role-password.test.ts — the decision a start makes about the role's
// password, without a cluster.
//
// `ensureRolePassword` sees a cluster through sessions opened with a given
// password. Here those sessions are a fake ROLE: it has one password, accepts a
// login with it and refuses (SQLSTATE 28P01) any other, and executes ALTER ROLE
// by actually changing its password. What is asserted is the role's password
// afterwards and the statement it received — never how many times something
// was called. The same states are proven on a real cluster, through the real
// `up`, by postgres-password.pg.test.ts.

import { describe, expect, it } from 'vitest';
import {
  EmbeddedPostgresPasswordError,
  LEGACY_PG_PASSWORD,
  ensureRolePassword,
  type RoleSession,
} from '../lib/postgres.ts';

const INSTALL = 'install-password-0123456789abcdef';

function sqlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

interface FakeRole {
  password: string;
  /** Every statement the role received, in order. */
  statements: string[];
  /** Makes ALTER ROLE fail, as a read-only role does. */
  alterFails?: Error;
  /** Makes ALTER ROLE "succeed" without changing anything. */
  alterIsNoop?: boolean;
  /** Makes every login fail with this, whatever the password. */
  loginFails?: Error;
  sessionAs: (password: string) => RoleSession;
}

function fakeRole(password: string, opts: Partial<FakeRole> = {}): FakeRole {
  const role: FakeRole = {
    password,
    statements: [],
    ...opts,
    sessionAs: (pw: string): RoleSession => {
      let open = false;
      return {
        connect: async () => {
          if (role.loginFails) throw role.loginFails;
          if (pw !== role.password) {
            throw sqlError('28P01', 'password authentication failed for user "nodalai"');
          }
          open = true;
        },
        query: async (sql: string) => {
          if (!open) throw new Error('not connected');
          role.statements.push(sql);
          if (role.alterFails) throw role.alterFails;
          const m = /^ALTER ROLE nodalai WITH PASSWORD '((?:[^']|'')*)'$/.exec(sql);
          if (m && !role.alterIsNoop) role.password = m[1]!.replace(/''/g, "'");
          return {};
        },
        end: async () => {
          open = false;
        },
      };
    },
  };
  return role;
}

async function failure(p: Promise<unknown>): Promise<EmbeddedPostgresPasswordError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(EmbeddedPostgresPasswordError);
    return err as EmbeddedPostgresPasswordError;
  }
  throw new Error('expected a refusal, got a success');
}

describe('ensureRolePassword @cap:installer-et-demarrer/moteur', () => {
  it('a role on the install password is left as it is', async () => {
    const role = fakeRole(INSTALL);
    expect(await ensureRolePassword(role.sessionAs, INSTALL)).toBe('kept');
    expect(role.password).toBe(INSTALL);
    expect(role.statements).toEqual([]);
  });

  it('a role on the shipped password is moved to the install password, and the move is read back', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD);
    expect(await ensureRolePassword(role.sessionAs, INSTALL)).toBe('replaced');
    expect(role.password).toBe(INSTALL);
    expect(role.statements).toEqual([`ALTER ROLE nodalai WITH PASSWORD '${INSTALL}'`]);
  });

  it('a quote in the password is escaped, not executed', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD);
    const odd = "it's-a-hand-edited-password";
    expect(await ensureRolePassword(role.sessionAs, odd)).toBe('replaced');
    expect(role.password).toBe(odd);
    expect(role.statements).toEqual([
      `ALTER ROLE nodalai WITH PASSWORD 'it''s-a-hand-edited-password'`,
    ]);
  });

  it('a role on neither password: REFUSED, with the SQLSTATE, and nothing sent to it', async () => {
    const role = fakeRole('some-other-password-0123456789');
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_REFUSED');
    expect(err.message).toMatch(/authentication failed \(SQLSTATE 28P01\)/);
    expect(role.statements).toEqual([]);
    expect(role.password).toBe('some-other-password-0123456789');
  });

  it('a move the server refuses: NOT_SET, with the server reason, and the role unchanged', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      alterFails: sqlError('25006', 'cannot execute ALTER ROLE in a read-only transaction'),
    });
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('cannot execute ALTER ROLE in a read-only transaction');
    expect(err.message).toContain('SQLSTATE 25006');
    expect(role.password).toBe(LEGACY_PG_PASSWORD);
  });

  it('a move that returns but does not take: NOT_SET, because it is read back', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, { alterIsNoop: true });
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('still refuses');
    expect(role.password).toBe(LEGACY_PG_PASSWORD);
  });

  it('a login that fails for another reason: UNCHECKED, never taken for a refusal', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      loginFails: sqlError('53300', 'sorry, too many clients already'),
    });
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_UNCHECKED');
    expect(err.message).toContain('too many clients');
    expect(role.statements).toEqual([]);
  });
});
