// markers-real-path.test.ts — `realPathOf` of the projects goes through THE
// rule (`@nodal-agents/shared/real-path`), never a climb of its own, and keeps
// its own reading of the path: `normalizePath` before the call and after it.
//
// What the rule probes, for each system's paths (never `//server` alone, never
// `C:` alone, never the POSIX root, a backslash on POSIX), is proved once, on
// any machine, by shared's real-path-probes.test.ts. Here the rule is replaced
// by a spy: what reaches it, and what comes back, are the whole contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
vi.mock('@nodal-agents/shared/real-path', () => ({
  realPathOf: (p: string): string => {
    calls.push(p);
    return 'R:\\resolved\\by\\the\\rule\\';
  },
}));

const { realPathOf } = await import('../../projects/markers');

beforeEach(() => {
  calls.length = 0;
});

describe('realPathOf of the projects — through the shared rule', () => {
  it('hands the rule the path normalised, and normalises what the rule answers', () => {
    expect(realPathOf('X:\\proj\\src\\')).toBe('R:/resolved/by/the/rule');
    expect(calls).toEqual(['X:/proj/src']);
  });

  it('does the same for a path already written with `/`, once per call', () => {
    expect(realPathOf('/srv/proj/src/x.ts')).toBe('R:/resolved/by/the/rule');
    expect(calls).toEqual(['/srv/proj/src/x.ts']);
  });
});
