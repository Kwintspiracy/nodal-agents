// scram-verifier.test.ts — the SCRAM-SHA-256 verifier the CLI sends instead
// of a password (#1282), proven against the exchange of RFC 7677 section 3.
//
// The RFC gives no StoredKey or ServerKey, only what an exchange carries: the
// salt, the iteration count, the client's proof and the server's signature.
// Both keys of the verifier are checked through them, by computation done
// here and not by the module: ServerSignature = HMAC(ServerKey, AuthMessage)
// must be the RFC's `v=`, and ClientKey = proof XOR HMAC(StoredKey,
// AuthMessage) must hash to StoredKey.

import { describe, expect, it } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { isStoredPasswordForm, scramSha256Verifier } from '../lib/scram-verifier.ts';

// RFC 7677 section 3, user 'user', password 'pencil'.
const RFC_SALT = 'W22ZaJ0SNY7soEsUEjb6gQ==';
const CLIENT_FIRST_BARE = 'n=user,r=rOprNGfwEbeRWgbNEkqO';
const SERVER_FIRST = `r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=${RFC_SALT},i=4096`;
const CLIENT_FINAL_WITHOUT_PROOF = 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
const RFC_PROOF = 'dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=';
const RFC_SERVER_SIGNATURE = '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=';
const AUTH_MESSAGE = `${CLIENT_FIRST_BARE},${SERVER_FIRST},${CLIENT_FINAL_WITHOUT_PROOF}`;

const VERIFIER_SHAPE =
  /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2}):([A-Za-z0-9+/]+={0,2})$/;

function parts(verifier: string): {
  iterations: number;
  salt: string;
  storedKey: Buffer;
  serverKey: Buffer;
} {
  const m = VERIFIER_SHAPE.exec(verifier);
  if (!m) throw new Error('not a SCRAM-SHA-256 verifier');
  return {
    iterations: Number(m[1]),
    salt: m[2]!,
    storedKey: Buffer.from(m[3]!, 'base64'),
    serverKey: Buffer.from(m[4]!, 'base64'),
  };
}

describe('scramSha256Verifier @cap:installer-et-demarrer/moteur', () => {
  it("RFC 7677's exchange: the verifier's ServerKey signs it as the RFC's server did, and its StoredKey checks the RFC's client proof", () => {
    const v = parts(scramSha256Verifier('pencil', Buffer.from(RFC_SALT, 'base64'), 4096));
    expect({ iterations: v.iterations, salt: v.salt }).toEqual({
      iterations: 4096,
      salt: RFC_SALT,
    });

    const serverSignature = createHmac('sha256', v.serverKey).update(AUTH_MESSAGE).digest('base64');
    expect(serverSignature).toBe(RFC_SERVER_SIGNATURE);

    const clientSignature = createHmac('sha256', v.storedKey).update(AUTH_MESSAGE).digest();
    const proof = Buffer.from(RFC_PROOF, 'base64');
    const clientKey = Buffer.from(proof.map((byte, i) => byte ^ clientSignature[i]!));
    expect(createHash('sha256').update(clientKey).digest('base64')).toBe(
      v.storedKey.toString('base64'),
    );
  });

  it("a password other than the RFC's gives keys that do not check the RFC's exchange", () => {
    const v = parts(scramSha256Verifier('pencil2', Buffer.from(RFC_SALT, 'base64'), 4096));
    expect(createHmac('sha256', v.serverKey).update(AUTH_MESSAGE).digest('base64')).not.toBe(
      RFC_SERVER_SIGNATURE,
    );
  });

  it("by default: PostgreSQL's own shape (4096 iterations, a 16-byte salt), a new salt each time, and never the password in it", () => {
    for (const password of [
      'K7c-u2bO6s_hY0q1Wm3xZp9TnLd4eRfA',
      "it's-a-hand-edited-password",
      'pässwörd-précomposé',
    ]) {
      const a = scramSha256Verifier(password);
      const b = scramSha256Verifier(password);
      const pa = parts(a);
      expect(pa.iterations).toBe(4096);
      expect(Buffer.from(pa.salt, 'base64')).toHaveLength(16);
      expect(pa.storedKey).toHaveLength(32);
      expect(pa.serverKey).toHaveLength(32);
      expect(a).not.toBe(b);
      expect(a).not.toContain(password);
      expect(isStoredPasswordForm(a)).toBe(true);
    }
  });
});

describe('isStoredPasswordForm @cap:installer-et-demarrer/moteur', () => {
  it('accepts the two forms PostgreSQL stores as they are, and nothing else', () => {
    expect(isStoredPasswordForm(scramSha256Verifier('x'))).toBe(true);
    expect(isStoredPasswordForm(`md5${'0123456789abcdef'.repeat(2)}`)).toBe(true);
    for (const other of [
      '',
      'pencil',
      'SCRAM-SHA-256$4096:salt',
      `md5${'0'.repeat(31)}`,
      `SCRAM-SHA-256$4096:${RFC_SALT}$a:b'; DROP ROLE nodalai; --`,
      null,
      undefined,
      42,
    ]) {
      expect(isStoredPasswordForm(other), String(other)).toBe(false);
    }
  });
});
