// scram-verifier.ts — a password as PostgreSQL stores it, computed here, so
// that the password itself never travels in the text of a statement (#1282).
//
// `ALTER ROLE … PASSWORD 'x'` takes no bind parameter: the value is in the
// statement's text, and PostgreSQL writes the text of a failed statement to
// its log (`log_min_error_statement`, default ERROR). A string already in
// SCRAM-SHA-256 form is stored as it is ("If the presented password string is
// already in MD5-encrypted or SCRAM-encrypted format, then it is stored as-is
// regardless of password_encryption", PostgreSQL's CREATE ROLE page). This is
// what `psql`'s `\password` sends (libpq's PQencryptPasswordConn).
//
// Why not the driver: `pg` 8.20 has no public function that builds one (its
// lib/crypto/sasl.js only runs the client side of an exchange).
//
// What this does NOT do: SASLprep. The server normalises a password it
// receives before it checks it against a verifier (`scram_verify_plain_password`
// calls `pg_saslprep`), and a pure-ASCII password is left as it is. A verifier
// computed here on a password SASLprep would change does not match what the
// server computes at login; `ensureRolePassword` reads every change back by a
// login and undoes one the server refuses.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

/** PostgreSQL's default `scram_iterations`. */
export const SCRAM_ITERATIONS = 4096;
/** PostgreSQL's SCRAM salt length (SCRAM_DEFAULT_SALT_LEN). */
const SALT_BYTES = 16;
const KEY_BYTES = 32;

/**
 * The SCRAM-SHA-256 verifier of `password` (RFC 5802, RFC 7677), in the text
 * form pg_authid holds: `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`.
 * Computed on the password's UTF-8 bytes. The salt is drawn when not given.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(SALT_BYTES),
  iterations: number = SCRAM_ITERATIONS,
): string {
  const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, KEY_BYTES, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}` +
    `$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  );
}

const B64 = '[A-Za-z0-9+/]+={0,2}';
const STORED_FORMS = new RegExp(
  `^(?:SCRAM-SHA-256\\$[1-9][0-9]*:${B64}\\$${B64}:${B64}|md5[0-9a-f]{32})$`,
);

/**
 * Is `value` one of the two forms PostgreSQL stores as it is: a SCRAM-SHA-256
 * verifier or an MD5 hash? Neither can hold a quote, so either can be written
 * between quotes in a statement as it is.
 */
export function isStoredPasswordForm(value: unknown): value is string {
  return typeof value === 'string' && STORED_FORMS.test(value);
}
