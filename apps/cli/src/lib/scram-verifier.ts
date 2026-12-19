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
// calls `pg_saslprep`), and leaves a pure-ASCII one as it is (its
// `pg_is_ascii` shortcut). So a verifier computed here answers for a password
// of printable ASCII characters only (`isPrintableAscii`); `ensureRolePassword`
// refuses any other before it touches the role.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

/** PostgreSQL's default `scram_iterations`. */
export const SCRAM_ITERATIONS = 4096;
/** PostgreSQL's SCRAM salt length (SCRAM_DEFAULT_SALT_LEN). */
const SALT_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Is every character of `password` printable ASCII (U+0020 to U+007E)? On
 * that set SASLprep is the identity (RFC 4013; PostgreSQL's `pg_saslprep`
 * returns pure ASCII as it is), so the verifier computed here is the one the
 * server checks a login against.
 */
export function isPrintableAscii(password: string): boolean {
  return /^[\x20-\x7e]*$/.test(password);
}

/**
 * The SCRAM-SHA-256 verifier of `password` (RFC 5802, RFC 7677), in the text
 * form pg_authid holds: `SCRAM-SHA-256$4096:<salt>$<StoredKey>:<ServerKey>`.
 * Computed on the password's UTF-8 bytes, with PostgreSQL's iteration count
 * and a 16-byte salt, drawn when not given.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(SALT_BYTES),
): string {
  if (salt.length !== SALT_BYTES) {
    throw new Error(
      `SCRAM_SALT_LENGTH: a salt of ${SALT_BYTES} bytes is required, got ${salt.length}`,
    );
  }
  const salted = pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    salt,
    SCRAM_ITERATIONS,
    KEY_BYTES,
    'sha256',
  );
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}` +
    `$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  );
}

/** Is `text` the canonical base64 of exactly `bytes` bytes? */
function isBase64Of(text: string, bytes: number): boolean {
  const decoded = Buffer.from(text, 'base64');
  return decoded.length === bytes && decoded.toString('base64') === text;
}

/**
 * Is `value` exactly the form `scramSha256Verifier` produces: 4096
 * iterations, a 16-byte salt and two 32-byte keys, each in canonical base64?
 * Nothing else: PostgreSQL treats a string it cannot parse as a verifier as a
 * password in clear, and hashes it.
 */
export function isScramSha256Verifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^SCRAM-SHA-256\$4096:([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(
    value,
  );
  return (
    m !== null &&
    isBase64Of(m[1]!, SALT_BYTES) &&
    isBase64Of(m[2]!, KEY_BYTES) &&
    isBase64Of(m[3]!, KEY_BYTES)
  );
}
