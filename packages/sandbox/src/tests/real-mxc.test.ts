// real-mxc.test.ts — un job qui DÉCLARE jouer le vrai MXC ne saute aucune de
// ses preuves : une condition de machine qui manque y échoue (#1249, passe 7).

import { describe, it, expect, afterEach } from 'vitest';
import { REAL_MXC_REQUIRED_ENV, realMxcHereOrFail, realMxcPreconditionMissing } from './real-mxc';

const before = process.env[REAL_MXC_REQUIRED_ENV];
afterEach(() => {
  if (before === undefined) delete process.env[REAL_MXC_REQUIRED_ENV];
  else process.env[REAL_MXC_REQUIRED_ENV] = before;
});

/** Un contexte de test qui note ses sauts. */
const context = (): { skip: (note?: string) => void; skipped: (string | undefined)[] } => {
  const skipped: (string | undefined)[] = [];
  return { skip: (note) => void skipped.push(note), skipped };
};

describe('the real-MXC proofs: skipped and said, or failed in a job that declares them @cap:executer-une-commande/moteur', () => {
  it('a missing condition in a job that declares the real MXC fails, naming it, and skips nothing', () => {
    process.env[REAL_MXC_REQUIRED_ENV] = '1';
    const ctx = context();
    expect(() =>
      realMxcPreconditionMissing(ctx, 'the container does not reach the host loopback'),
    ).toThrow(
      'REAL_MXC_PRECONDITION_MISSING: this job declares the real MXC (NODAL_REAL_MXC_REQUIRED=1), and the container does not reach the host loopback',
    );
    expect(ctx.skipped).toEqual([]);
    expect(() => realMxcHereOrFail(false, 'this machine runs linux, not Windows')).toThrow(
      'REAL_MXC_PRECONDITION_MISSING: this job declares the real MXC (NODAL_REAL_MXC_REQUIRED=1), and this machine runs linux, not Windows',
    );
  });

  it('elsewhere the same condition skips the test, with its reason', () => {
    delete process.env[REAL_MXC_REQUIRED_ENV];
    const ctx = context();
    realMxcPreconditionMissing(ctx, 'the container does not reach the host loopback');
    expect(ctx.skipped).toEqual(['the container does not reach the host loopback']);
    expect(() => realMxcHereOrFail(false, 'this machine runs linux, not Windows')).not.toThrow();
  });

  it('a machine that has the real MXC passes, declared or not', () => {
    process.env[REAL_MXC_REQUIRED_ENV] = '1';
    expect(() => realMxcHereOrFail(true, 'unused')).not.toThrow();
  });
});
