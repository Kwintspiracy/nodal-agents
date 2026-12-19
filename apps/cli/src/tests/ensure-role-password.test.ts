// ensure-role-password.test.ts — the decision a start makes about the role's
// password, without a cluster.
//
// `ensureRolePassword` sees a cluster through sessions opened with a given
// password. Here those sessions are a fake ROLE that behaves as PostgreSQL's
// does with the `password` method the embedded cluster is created with: it
// stores a password FORM (a SCRAM-SHA-256 verifier), stores a form given to
// ALTER ROLE as it is, and checks a login by computing the ServerKey of the
// password it receives, normalised first (`scram_verify_plain_password`, which
// runs `pg_saslprep`; NFKC stands for it here, and is enough for the
// decomposed accent used below). What is asserted is the role's stored form
// afterwards, which passwords it then accepts, and the text of every statement
// it received — never how many times something was called. The same states
// are proven on a real cluster by role-password-log.pg.test.ts and
// postgres-password.pg.test.ts.

import { describe, expect, it } from 'vitest';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  EmbeddedPostgresPasswordError,
  LEGACY_PG_PASSWORD,
  ensureRolePassword,
  rolePasswordStatement,
  type RoleSession,
} from '../lib/postgres.ts';
import { scramSha256Verifier } from '../lib/scram-verifier.ts';

const INSTALL = 'install-password-0123456789abcdef';
const READ_FORM = 'SELECT rolpassword FROM pg_authid WHERE rolname = current_user';
const SET_FORM = /^ALTER ROLE nodalai PASSWORD '([^']*)'$/;

/** What the server does to a password before it checks it (pg_saslprep's normalisation). */
function serverPrep(password: string): string {
  return /^[\x00-\x7f]*$/.test(password) ? password : password.normalize('NFKC');
}

/** A verifier as PostgreSQL computes one, from the normalised password. */
function serverVerifier(password: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(serverPrep(password), salt, 4096, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest('base64');
  const serverKey = createHmac('sha256', salted).update('Server Key').digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${storedKey}:${serverKey}`;
}

/** Does a stored form accept this password, sent in clear? */
function accepts(stored: string, password: string): boolean {
  const m = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(stored);
  if (!m) return false;
  const salted = pbkdf2Sync(
    serverPrep(password),
    Buffer.from(m[2]!, 'base64'),
    Number(m[1]),
    32,
    'sha256',
  );
  return createHmac('sha256', salted).update('Server Key').digest('base64') === m[4];
}

function sqlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

interface FakeRole {
  /** The role's password as pg_authid holds it. */
  stored: unknown;
  /** Every statement the role received, in order. */
  statements: string[];
  /** Makes every ALTER ROLE fail, as a read-only role does. */
  alterFails?: Error;
  /** Makes the second ALTER ROLE and every later one fail. */
  laterAltersFail?: Error;
  /** Makes ALTER ROLE "succeed" without changing anything. */
  alterIsNoop?: boolean;
  /** Makes the read of the stored form fail. */
  readFails?: Error;
  /** Makes every login fail with this, whatever the password. */
  loginFails?: Error;
  sessionAs: (password: string) => RoleSession;
}

function fakeRole(password: string, opts: Partial<FakeRole> = {}): FakeRole {
  let alters = 0;
  const role: FakeRole = {
    stored: serverVerifier(password),
    statements: [],
    ...opts,
    sessionAs: (pw: string): RoleSession => {
      let open = false;
      return {
        connect: async () => {
          if (role.loginFails) throw role.loginFails;
          if (typeof role.stored !== 'string' || !accepts(role.stored, pw)) {
            throw sqlError('28P01', 'password authentication failed for user "nodalai"');
          }
          open = true;
        },
        query: async (sql: string) => {
          if (!open) throw new Error('not connected');
          role.statements.push(sql);
          if (sql === READ_FORM) {
            if (role.readFails) throw role.readFails;
            return [{ rolpassword: role.stored }];
          }
          const m = SET_FORM.exec(sql);
          if (!m) throw sqlError('42601', 'syntax error');
          alters += 1;
          if (role.alterFails) throw role.alterFails;
          if (role.laterAltersFail && alters > 1) throw role.laterAltersFail;
          if (!role.alterIsNoop) role.stored = m[1];
          return [];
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

/** The value appears in no statement the role received and in no error text. */
function expectNowhere(value: string, role: FakeRole, err?: Error): void {
  for (const sql of role.statements) expect(sql.includes(value), sql).toBe(false);
  if (err) {
    expect(err.message.includes(value), err.message).toBe(false);
    expect(String((err.cause as Error | undefined)?.message ?? '').includes(value)).toBe(false);
  }
}

// A password the server changes before it checks it: the accent is decomposed
// (e + U+0301), and NFKC composes it (U+00E9).
const NORMALISED_BY_THE_SERVER = 'cafe\u0301-install-password-0123456789';

describe('ensureRolePassword @cap:installer-et-demarrer/moteur', () => {
  it('a role on the install password is left as it is', async () => {
    const role = fakeRole(INSTALL);
    const before = role.stored;
    expect(await ensureRolePassword(role.sessionAs, INSTALL)).toBe('kept');
    expect(role.stored).toBe(before);
    expect(role.statements).toEqual([]);
  });

  for (const password of [
    INSTALL,
    "it's-a-hand-edited-password",
    'back\\slash "double" $dollar$ -- comment',
    'pässwörd-précomposé',
    '密码-パスワード-0123',
  ]) {
    it(`a role on the shipped password is moved to ${JSON.stringify(password)} by its verifier, never by the value, and the move is read back`, async () => {
      const role = fakeRole(LEGACY_PG_PASSWORD);
      const shipped = role.stored as string;
      expect(await ensureRolePassword(role.sessionAs, password)).toBe('replaced');

      expect(role.statements).toHaveLength(2);
      expect(role.statements[0]).toBe(READ_FORM);
      const sent = SET_FORM.exec(role.statements[1]!)?.[1];
      expect(sent).toMatch(
        /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/,
      );
      expect(sent).not.toBe(shipped);
      expectNowhere(password, role);

      // What the role answers to now: the install's password, and not the shipped one.
      expect(role.stored).toBe(sent);
      expect(accepts(role.stored as string, password)).toBe(true);
      expect(accepts(role.stored as string, LEGACY_PG_PASSWORD)).toBe(false);
    });
  }

  it('a password the server normalises: the role refuses it after ALTER ROLE, so the role is PUT BACK on the form it had, and NOT_SET says so', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD);
    const shipped = role.stored as string;
    const err = await failure(ensureRolePassword(role.sessionAs, NORMALISED_BY_THE_SERVER));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('put back on the password it had');
    expect(err.message).toContain('SQLSTATE 28P01');

    // The statements: the read, the move, the restore of the form read.
    expect(role.statements).toHaveLength(3);
    expect(role.statements[0]).toBe(READ_FORM);
    expect(role.statements[1]).toMatch(SET_FORM);
    expect(role.statements[2]).toBe(`ALTER ROLE nodalai PASSWORD '${shipped}'`);
    expectNowhere(NORMALISED_BY_THE_SERVER, role, err);

    // The database opens with the shipped password, as before the start.
    expect(role.stored).toBe(shipped);
    expect(accepts(shipped, LEGACY_PG_PASSWORD)).toBe(true);
  });

  it('a move that returns but does not take: NOT_SET, because it is read back, and the form it had is put back', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, { alterIsNoop: true });
    const shipped = role.stored as string;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('still refuses');
    expect(err.message).toContain('put back on the password it had');
    expect(role.statements[2]).toBe(`ALTER ROLE nodalai PASSWORD '${shipped}'`);
    expect(role.stored).toBe(shipped);
    expectNowhere(INSTALL, role, err);
  });

  it('a restore that fails too: NOT_SET says both, with the server reason of each', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      laterAltersFail: sqlError('57P01', 'terminating connection due to administrator command'),
    });
    const err = await failure(ensureRolePassword(role.sessionAs, NORMALISED_BY_THE_SERVER));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('SQLSTATE 28P01');
    expect(err.message).toContain('could not be put back');
    expect(err.message).toContain(
      'terminating connection due to administrator command (SQLSTATE 57P01)',
    );
    expect(err.message).toContain('may now accept neither');
    expectNowhere(NORMALISED_BY_THE_SERVER, role, err);
  });

  it('a role on neither password: REFUSED, with the SQLSTATE, and nothing sent to it', async () => {
    const role = fakeRole('some-other-password-0123456789');
    const before = role.stored;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_REFUSED');
    expect(err.message).toMatch(/authentication failed \(SQLSTATE 28P01\)/);
    expect(role.statements).toEqual([]);
    expect(role.stored).toBe(before);
  });

  it('a move the server refuses: NOT_SET, with the server reason, and the role unchanged', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      alterFails: sqlError('25006', 'cannot execute ALTER ROLE in a read-only transaction'),
    });
    const shipped = role.stored;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('cannot execute ALTER ROLE in a read-only transaction');
    expect(err.message).toContain('SQLSTATE 25006');
    expect(role.statements).toHaveLength(2);
    expect(role.stored).toBe(shipped);
    expectNowhere(INSTALL, role, err);
  });

  it('the form the role has cannot be read: NOT_SET, and nothing is changed', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      readFails: sqlError('42501', 'permission denied for table pg_authid'),
    });
    const shipped = role.stored;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('permission denied for table pg_authid (SQLSTATE 42501)');
    expect(err.message).toContain('nothing was changed');
    expect(role.statements).toEqual([READ_FORM]);
    expect(role.stored).toBe(shipped);
  });

  for (const [label, stored] of [
    ['no password at all', null],
    ['a form PostgreSQL does not store', 'shipped-password-in-clear'],
  ] as const) {
    it(`the role holds ${label}: NOT_SET, nothing is changed, and the form read is not quoted`, async () => {
      const role = fakeRole(LEGACY_PG_PASSWORD);
      // The role logs in with the shipped password, and is read as holding `stored`.
      const sessionAs = (pw: string): RoleSession => {
        const s = role.sessionAs(pw);
        return {
          ...s,
          query: async (sql) => {
            if (sql === READ_FORM) {
              role.statements.push(sql);
              return [{ rolpassword: stored }];
            }
            return s.query(sql);
          },
        };
      };
      const before = role.stored;
      const err = await failure(ensureRolePassword(sessionAs, INSTALL));
      expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
      expect(err.message).toContain('nothing was changed');
      if (stored !== null) expect(err.message).not.toContain(stored);
      expect(role.statements).toEqual([READ_FORM]);
      expect(role.stored).toBe(before);
    });
  }

  it('the statement that sets a password is built from a stored form only: a password is refused before any statement exists, and not quoted', () => {
    const verifier = scramSha256Verifier(INSTALL);
    expect(rolePasswordStatement(verifier)).toBe(`ALTER ROLE nodalai PASSWORD '${verifier}'`);
    for (const value of [INSTALL, "x'; DROP ROLE nodalai; --", '']) {
      let message = '';
      try {
        rolePasswordStatement(value);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^ROLE_PASSWORD_NOT_A_STORED_FORM: /);
      if (value !== '') expect(message).not.toContain(value);
    }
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
