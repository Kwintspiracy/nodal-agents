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
import {
  isPrintableAscii,
  isScramSha256Verifier,
  scramSha256Verifier,
} from '../lib/scram-verifier.ts';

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
    const v = parts(scramSha256Verifier('pencil', Buffer.from(RFC_SALT, 'base64')));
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
    const v = parts(scramSha256Verifier('pencil2', Buffer.from(RFC_SALT, 'base64')));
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
      expect(isScramSha256Verifier(a)).toBe(true);
    }
  });
});

describe('isScramSha256Verifier @cap:installer-et-demarrer/moteur', () => {
  const SALT = Buffer.alloc(16, 1).toString('base64');
  const KEY = Buffer.alloc(32, 2).toString('base64');

  it('accepts exactly what scramSha256Verifier produces, and nothing else', () => {
    expect(isScramSha256Verifier(scramSha256Verifier('x'))).toBe(true);
    expect(isScramSha256Verifier(`SCRAM-SHA-256$4096:${SALT}$${KEY}:${KEY}`)).toBe(true);
    for (const [label, other] of [
      ['empty', ''],
      ['a password', 'pencil'],
      ['an MD5 form', `md5${'0123456789abcdef'.repeat(2)}`],
      ['the shape PostgreSQL would not parse', 'SCRAM-SHA-256$1:A$A:A'],
      ['another iteration count', `SCRAM-SHA-256$4097:${SALT}$${KEY}:${KEY}`],
      [
        'a 15-byte salt',
        `SCRAM-SHA-256$4096:${Buffer.alloc(15, 1).toString('base64')}$${KEY}:${KEY}`,
      ],
      [
        'a 31-byte key',
        `SCRAM-SHA-256$4096:${SALT}$${Buffer.alloc(31, 2).toString('base64')}:${KEY}`,
      ],
      ['non-canonical base64', `SCRAM-SHA-256$4096:${SALT.slice(0, 21)}B==$${KEY}:${KEY}`],
      ['a quote after it', `SCRAM-SHA-256$4096:${SALT}$${KEY}:${KEY}'; DROP ROLE nodalai; --`],
      ['null', null],
      ['a number', 42],
    ] as const) {
      expect(isScramSha256Verifier(other), label).toBe(false);
    }
  });

  it('a salt of another length is refused, never used', () => {
    expect(() => scramSha256Verifier('x', Buffer.alloc(15))).toThrow(/^SCRAM_SALT_LENGTH: /);
  });
});

describe('isPrintableAscii @cap:installer-et-demarrer/moteur', () => {
  it('printable ASCII only: U+0020 to U+007E', () => {
    for (const ok of [
      'K7c-u2bO6s_hY0q1Wm3xZp9TnLd4eRfA',
      "it's a ~hand-edited~ password!",
      ' ',
      '\\$"',
    ]) {
      expect(isPrintableAscii(ok), ok).toBe(true);
    }
    for (const no of [
      'pässwörd',
      'cafe\u0301',
      '密码',
      'tab\there',
      'nul\u0000',
      'del\u007f',
      'nbsp\u00a0',
    ]) {
      expect(isPrintableAscii(no), JSON.stringify(no)).toBe(false);
    }
  });
});
