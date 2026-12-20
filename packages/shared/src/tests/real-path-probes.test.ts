// real-path-probes.test.ts — what `realPathOf` PROBES when nothing exists, for
// each system's paths, on any machine. One rule, for the path given as for
// each ancestor, that counts segments whatever the separators around them:
// never a path without one (empty, separators only, the POSIX root); on
// Windows never a path that starts with `//` below its second segment, nor the
// device form of a share below its fourth (`//server`, `//?/UNC/server`):
// climbing from a share must never land anywhere but in that share; nor `C:`
// alone (the drive's current folder, not its root); on POSIX a backslash is a
// character of a name, never a separator. What is not probed is given back as
// written: an empty path stays empty, never a root. The disk is replaced by a
// spy that records each probe and refuses it, unless a line gives it an
// answer: the only way to prove what is NOT tried, and to read a system's
// paths on another.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as NodeFs from 'node:fs';

const probes: string[] = [];
/** What the fake disk answers for a probe; any other probe is refused. */
const answers = new Map<string, string>();
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const probe = (p: string): string => {
    probes.push(String(p));
    const answer = answers.get(String(p));
    if (answer === undefined) throw new Error('ENOENT');
    return answer;
  };
  return { ...actual, realpathSync: Object.assign(probe, { native: probe }) };
});

const { realPathOf } = await import('../real-path');

beforeEach(() => {
  probes.length = 0;
  answers.clear();
});

describe('realPathOf — what is probed, Windows paths', () => {
  const win = (p: string): string => realPathOf(p, 'win32');
  const asWritten = (p: string): string => p.replace(/\//g, '\\');

  it('a UNC path: the climb stops at the share, never the server alone', () => {
    const p = '//nas-unavailable/projects/app/src/x.ts';
    expect(win(p)).toBe(asWritten(p));
    expect(probes).toEqual([
      p,
      '//nas-unavailable/projects/app/src',
      '//nas-unavailable/projects/app',
      '//nas-unavailable/projects',
    ]);
  });

  it('a UNC path written with backslashes is read the same way', () => {
    expect(win('\\\\nas-unavailable\\projects\\app')).toBe('\\\\nas-unavailable\\projects\\app');
    expect(probes).toEqual(['//nas-unavailable/projects/app', '//nas-unavailable/projects']);
  });

  it.each([
    [
      'three leading separators, probed down to the second segment',
      '///srv/share/app',
      ['///srv/share/app', '///srv/share'],
    ],
    [
      'the device form of a share',
      '\\\\?\\UNC\\srv\\share\\a',
      ['//?/UNC/srv/share/a', '//?/UNC/srv/share'],
    ],
    [
      'the device form of a share, `unc` in lower case',
      '\\\\?\\unc\\srv\\share\\a',
      ['//?/unc/srv/share/a', '//?/unc/srv/share'],
    ],
    [
      'the other device form of a share',
      '\\\\.\\UNC\\srv\\share\\a',
      ['//./UNC/srv/share/a', '//./UNC/srv/share'],
    ],
    ['a drive in its device form', '\\\\?\\C:\\a', ['//?/C:/a', 'C:/']],
  ])('%s: the climb stops where the rule says', (_what, p, expected) => {
    expect(win(p)).toBe(asWritten(p));
    expect(probes).toEqual(expected);
  });

  // After the leading run, a run of separators is one separator: the climb
  // never meets an empty segment, and every spelling has one answer.
  it.each([
    'C:\\Users\\RUNNER~1\\a\\b',
    'C:\\Users\\RUNNER~1\\a\\\\b',
    'C:\\Users\\RUNNER~1\\\\a\\\\b',
    'C:/Users//RUNNER~1/a//b/',
  ])(
    '%j, absent under an alias: one answer and one climb, whatever the runs of separators',
    (p) => {
      answers.set('C:/Users/RUNNER~1', 'C:\\Users\\runneradmin');
      expect(win(p)).toBe('C:\\Users\\runneradmin\\a\\b');
      expect(probes).toEqual(['C:/Users/RUNNER~1/a/b', 'C:/Users/RUNNER~1/a', 'C:/Users/RUNNER~1']);
    },
  );

  it.each([
    [
      'a share with a doubled separator after the server',
      '\\\\srv\\\\share\\app',
      ['//srv/share/app', '//srv/share'],
    ],
    [
      'a doubled separator under a share',
      '\\\\srv\\share\\a\\\\b',
      ['//srv/share/a/b', '//srv/share/a', '//srv/share'],
    ],
  ])('%s: probed and answered with its runs reduced', (_what, p, expected) => {
    expect(win(p)).toBe(asWritten(expected[0]!));
    expect(probes).toEqual(expected);
  });

  it('an absent path under a share stays under that share, even where `//srv` alone would answer a local folder', () => {
    answers.set('//srv', 'C:\\local\\srv');
    expect(win('\\\\srv\\share\\a\\b')).toBe('\\\\srv\\share\\a\\b');
    expect(probes).toEqual(['//srv/share/a/b', '//srv/share/a', '//srv/share']);
  });

  it('a drive path: `C:/` is probed, never `C:`', () => {
    const p = 'C:/nowhere/x.ts';
    expect(win(p)).toBe(asWritten(p));
    expect(probes).toEqual([p, 'C:/nowhere', 'C:/']);
  });

  it.each([
    ['', ''],
    ['/', '\\'],
    ['//', '\\\\'],
    ['///', '\\\\\\'],
    ['\\\\', '\\\\'],
    ['\\\\srv', '\\\\srv'],
    ['\\\\srv\\', '\\\\srv'],
    ['///srv', '\\\\\\srv'],
    ['\\\\?', '\\\\?'],
    ['\\\\?\\UNC', '\\\\?\\UNC'],
    ['\\\\?\\UNC\\srv', '\\\\?\\UNC\\srv'],
    ['\\\\?\\unc\\srv', '\\\\?\\unc\\srv'],
    ['\\\\.\\UNC\\srv', '\\\\.\\UNC\\srv'],
    ['\\\\?\\UNC\\\\srv', '\\\\?\\UNC\\srv'],
  ])('%j names no folder it could probe: given back as %j, nothing probed', (p, answer) => {
    expect(win(p)).toBe(answer);
    expect(probes).toEqual([]);
  });

  it('a drive root is probed as `C:/`, whatever its spelling, and nothing above it', () => {
    for (const root of ['C:', 'C:\\', 'C:/']) {
      probes.length = 0;
      expect(win(root)).toBe('C:\\');
      expect(probes).toEqual(['C:/']);
    }
  });

  it('a drive alone in its device form is probed as its root `C:/` too, never the volume', () => {
    for (const root of ['\\\\?\\C:', '\\\\?\\C:\\', '\\\\.\\C:', '//?/C:/']) {
      probes.length = 0;
      win(root);
      expect(probes).toEqual(['C:/']);
    }
  });
});

describe('realPathOf — what is probed, POSIX paths', () => {
  const posix = (p: string): string => realPathOf(p, 'linux');

  it.each([
    ['', ''],
    ['/', '/'],
    ['//', '//'],
    ['///', '///'],
  ])('%j names no folder it could probe: given back as %j, nothing probed', (p, answer) => {
    expect(posix(p)).toBe(answer);
    expect(probes).toEqual([]);
  });

  it.each(['/tmp/link/a/b', '/tmp/link/a//b', '/tmp//link///a//b'])(
    '%j, absent under a link: one answer and one climb, whatever the runs of separators',
    (p) => {
      answers.set('/tmp/link', '/private/real');
      expect(posix(p)).toBe('/private/real/a/b');
      expect(probes).toEqual(['/tmp/link/a/b', '/tmp/link/a', '/tmp/link']);
    },
  );

  it('the root `/` is not probed', () => {
    const p = '/nowhere/at/all';
    expect(posix(p)).toBe(p);
    expect(probes).toEqual([p, '/nowhere/at', '/nowhere']);
  });

  it('a backslash is a character of a name: the folder `a\\b` is climbed as one folder, and given back as written', () => {
    const p = '/srv/a\\b/c';
    expect(posix(p)).toBe(p);
    expect(probes).toEqual([p, '/srv/a\\b', '/srv']);
  });

  it('a path that starts with `//` is no share: it climbs like any other and stops before the root', () => {
    const p = '//srv/a/b';
    expect(posix(p)).toBe(p);
    expect(probes).toEqual([p, '//srv/a', '//srv']);
  });
});
