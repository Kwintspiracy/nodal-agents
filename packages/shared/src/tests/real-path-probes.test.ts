// real-path-probes.test.ts — what `realPathOf` PROBES when nothing exists: never
// `//server` alone (on Windows a synchronous network resolution that can wait
// on a server that is gone, and the caller's thread with it), never `C:` alone
// (the drive's current folder, not its root), never the POSIX root. The disk
// is replaced by a spy that refuses everything and records each probe: the
// only way to prove what is NOT tried without depending on a network.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as NodeFs from 'node:fs';
import { sep } from 'node:path';

const probes: string[] = [];
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const refuse = (p: string): never => {
    probes.push(String(p));
    throw new Error('ENOENT');
  };
  return { ...actual, realpathSync: Object.assign(refuse, { native: refuse }) };
});

const { realPathOf } = await import('../real-path');
const asWritten = (p: string): string => p.replace(/\//g, sep);

beforeEach(() => {
  probes.length = 0;
});

describe('realPathOf — what is probed', () => {
  it('a UNC path: the climb stops at the share, never the server alone', () => {
    const p = '//nas-unavailable/projects/app/src/x.ts';
    expect(realPathOf(p)).toBe(asWritten(p));
    expect(probes).toEqual([
      p,
      '//nas-unavailable/projects/app/src',
      '//nas-unavailable/projects/app',
      '//nas-unavailable/projects',
    ]);
  });

  it('a UNC path written with backslashes is read the same way', () => {
    realPathOf('\\\\nas-unavailable\\projects\\app');
    expect(probes).toEqual(['//nas-unavailable/projects/app', '//nas-unavailable/projects']);
  });

  it('a drive path: `C:/` is probed, never `C:`', () => {
    const p = 'C:/nowhere/x.ts';
    expect(realPathOf(p)).toBe(asWritten(p));
    expect(probes).toEqual([p, 'C:/nowhere', 'C:/']);
  });

  it('a drive root is probed as `C:/`, whatever its spelling, and nothing above it', () => {
    for (const root of ['C:', 'C:\\', 'C:/']) {
      probes.length = 0;
      expect(realPathOf(root)).toBe(asWritten('C:/'));
      expect(probes).toEqual(['C:/']);
    }
  });

  it('a POSIX path: the root `/` is not probed', () => {
    const p = '/nowhere/at/all';
    expect(realPathOf(p)).toBe(asWritten(p));
    expect(probes).toEqual([p, '/nowhere/at', '/nowhere']);
  });
});
