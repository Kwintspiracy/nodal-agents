// ensure-role-password.test.ts — the decision a start makes about the role's
// password, without a cluster.
//
// `ensureRolePassword` sees a cluster through sessions opened with a given
// password. Here those sessions are a fake ROLE that behaves as PostgreSQL's
// does with the `password` method the embedded cluster is created with: it
// stores a SCRAM-SHA-256 verifier, stores the one given to ALTER ROLE as it
// is, and checks a login by computing the ServerKey of the password it
// receives, normalised first for a non-ASCII password
// (`scram_verify_plain_password` runs `pg_saslprep`; NFKC stands for it here).
// What is asserted is the role's stored form afterwards, which passwords it
// then accepts, the text of every statement it received, and that no session
// is left open — never how many times something was called. The same states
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
const SET_VERIFIER = /^ALTER ROLE nodalai PASSWORD '([^']*)'$/;
const VERIFIER_SHAPE =
  /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/;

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

/** Does a stored verifier accept this password, sent in clear? */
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
  stored: string;
  /** Every statement the role received, in order. */
  statements: string[];
  /** Sessions connected and not yet ended. */
  open: number;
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
    stored: serverVerifier(password),
    statements: [],
    open: 0,
    ...opts,
    sessionAs: (pw: string): RoleSession => {
      let connected = false;
      return {
        connect: async () => {
          if (role.loginFails) throw role.loginFails;
          if (!accepts(role.stored, pw)) {
            throw sqlError('28P01', 'password authentication failed for user "nodalai"');
          }
          connected = true;
          role.open += 1;
        },
        query: async (sql: string) => {
          if (!connected) throw new Error('not connected');
          role.statements.push(sql);
          const m = SET_VERIFIER.exec(sql);
          if (!m) throw sqlError('42601', 'syntax error');
          if (role.alterFails) throw role.alterFails;
          if (!role.alterIsNoop) role.stored = m[1]!;
          return [];
        },
        end: async () => {
          if (connected) role.open -= 1;
          connected = false;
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

// Passwords outside printable ASCII, for which Nodal cannot answer for the
// verifier: a precomposed accent, a decomposed one (e + U+0301, which the
// server's NFKC composes), CJK, a tab, a no-break space.
const OUTSIDE_PRINTABLE_ASCII = [
  'pässwörd-précomposé-0123456789',
  'cafe\u0301-install-password-0123456789',
  '密码-パスワード-0123456789abcdef',
  'tab\tinside-the-password-0123456789',
  'no-break\u00a0space-password-0123456789',
];

describe('ensureRolePassword @cap:installer-et-demarrer/moteur', () => {
  it('a role on the install password is left as it is', async () => {
    const role = fakeRole(INSTALL);
    const before = role.stored;
    expect(await ensureRolePassword(role.sessionAs, INSTALL)).toBe('kept');
    expect(role.stored).toBe(before);
    expect(role.statements).toEqual([]);
    expect(role.open).toBe(0);
  });

  for (const password of OUTSIDE_PRINTABLE_ASCII) {
    it(`a role that already accepts ${JSON.stringify(password)} (set in clear by an earlier version) is kept: the ASCII rule never reaches it`, async () => {
      const role = fakeRole(password);
      const before = role.stored;
      expect(await ensureRolePassword(role.sessionAs, password)).toBe('kept');
      expect(role.stored).toBe(before);
      expect(role.statements).toEqual([]);
      expect(role.open).toBe(0);
    });
  }

  for (const password of [
    INSTALL,
    'K7c-u2bO6s_hY0q1Wm3xZp9TnLd4eRfA',
    "it's-a-hand-edited-password",
    'back\\slash "double" $dollar$ -- comment ~!',
    'with spaces in it 0123456789',
  ]) {
    it(`a role on the shipped password is moved to ${JSON.stringify(password)} by its verifier, never by the value, and the move is read back`, async () => {
      const role = fakeRole(LEGACY_PG_PASSWORD);
      const shipped = role.stored;
      expect(await ensureRolePassword(role.sessionAs, password)).toBe('replaced');

      expect(role.statements).toHaveLength(1);
      const sent = SET_VERIFIER.exec(role.statements[0]!)?.[1];
      expect(sent).toMatch(VERIFIER_SHAPE);
      expect(sent).not.toBe(shipped);
      expectNowhere(password, role);
      expect(role.open).toBe(0);

      // What the role answers to now: the install's password, and not the shipped one.
      expect(role.stored).toBe(sent);
      expect(accepts(role.stored, password)).toBe(true);
      expect(accepts(role.stored, LEGACY_PG_PASSWORD)).toBe(false);
    });
  }

  for (const password of OUTSIDE_PRINTABLE_ASCII) {
    it(`a role on the shipped password and ${JSON.stringify(password)} in config.json: refused BEFORE the role is touched, nothing sent, every session closed`, async () => {
      const role = fakeRole(LEGACY_PG_PASSWORD);
      const shipped = role.stored;
      const err = await failure(ensureRolePassword(role.sessionAs, password));
      expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
      expect(err.message).toContain('outside printable ASCII');
      expect(err.message).toContain('nothing was changed');
      expect(err.message).toContain('Remove `postgresPassword` from config.json');
      expectNowhere(password, role, err);

      expect(role.statements).toEqual([]);
      expect(role.open).toBe(0);
      expect(role.stored).toBe(shipped);
      expect(accepts(role.stored, LEGACY_PG_PASSWORD)).toBe(true);
    });
  }

  it('a move the server refuses: NOT_SET, with the server reason, and the role unchanged', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, {
      alterFails: sqlError('25006', 'cannot execute ALTER ROLE in a read-only transaction'),
    });
    const shipped = role.stored;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('cannot execute ALTER ROLE in a read-only transaction');
    expect(err.message).toContain('SQLSTATE 25006');
    expect(role.statements).toHaveLength(1);
    expect(role.stored).toBe(shipped);
    expect(role.open).toBe(0);
    expectNowhere(INSTALL, role, err);
  });

  it('a move that returns but does not take: NOT_SET, because it is read back', async () => {
    const role = fakeRole(LEGACY_PG_PASSWORD, { alterIsNoop: true });
    const shipped = role.stored;
    const err = await failure(ensureRolePassword(role.sessionAs, INSTALL));
    expect(err.code).toBe('EMBEDDED_POSTGRES_PASSWORD_NOT_SET');
    expect(err.message).toContain('still refuses');
    expect(role.stored).toBe(shipped);
    expect(role.open).toBe(0);
    expectNowhere(INSTALL, role, err);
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

  it('the statement that sets a password is built from a verifier computed by Nodal only: anything else is refused before a statement exists, and not quoted', () => {
    const verifier = scramSha256Verifier(INSTALL);
    expect(rolePasswordStatement(verifier)).toBe(`ALTER ROLE nodalai PASSWORD '${verifier}'`);
    for (const value of [
      INSTALL,
      `md5${'0123456789abcdef'.repeat(2)}`,
      'SCRAM-SHA-256$1:A$A:A',
      `${verifier}'; DROP ROLE nodalai; --`,
      '',
    ]) {
      let message = '';
      try {
        rolePasswordStatement(value);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^ROLE_PASSWORD_NOT_A_VERIFIER: /);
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
