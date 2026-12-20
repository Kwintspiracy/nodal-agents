// real-path.test.ts — the real path of a path that may not exist yet: two
// spellings of one folder give one answer, whether the folder exists or not.
//
// The alias is a real one, made on this disk: a junction on Windows (no
// privilege needed), a symbolic link elsewhere. A Windows short name is proved
// only where the machine already provides one (the temporary folder of the
// GitHub Windows runner is written `RUNNER~1`): nothing here changes a machine
// setting to fabricate one.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { realPathOf } from '../real-path';

let base: string;
let target: string;
let alias: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'nodal-real-path-')));
  target = join(base, 'target');
  alias = join(base, 'alias');
  mkdirSync(join(target, 'exists'), { recursive: true });
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('realPathOf — one folder, one answer, whether it exists or not', () => {
  it('an existing folder reached through an alias is its target', () => {
    expect(realPathOf(join(alias, 'exists'))).toBe(join(target, 'exists'));
  });

  it('an absent folder under an alias is the same absent folder under its target, at any depth', () => {
    for (const rest of [['absent'], ['absent', 'deeper', 'still']]) {
      expect(realPathOf(join(alias, ...rest))).toBe(join(target, ...rest));
      expect(realPathOf(join(target, ...rest))).toBe(join(target, ...rest));
    }
  });

  it('an absent folder under an existing one keeps the existing one resolved', () => {
    expect(realPathOf(join(alias, 'exists', 'absent'))).toBe(join(target, 'exists', 'absent'));
  });

  it('reads a run of separators between two absent levels as one, under an alias', () => {
    const doubled = `${join(alias, 'absent')}${sep}${sep}deeper`;
    expect(realPathOf(doubled)).toBe(join(target, 'absent', 'deeper'));
  });

  it('reads either separator and a trailing one, and answers with the system one', () => {
    const forward = `${join(alias, 'absent').replace(/\\/g, '/')}/`;
    expect(realPathOf(forward)).toBe(join(target, 'absent'));
  });

  // A drive letter that no machine running this suite carries; where one does,
  // the case is not this one and is not played.
  const noRoot = process.platform === 'win32' ? 'Q:\\' : '/nodal-absent-root';
  const noRootExists = ((): boolean => {
    try {
      realpathSync.native(noRoot);
      return true;
    } catch {
      return false;
    }
  })();
  it.runIf(!noRootExists)('a path whose every ancestor is absent is given back as written', () => {
    const nowhere = join(noRoot, 'nodal-absent', 'a');
    expect(realPathOf(nowhere)).toBe(nowhere);
  });

  // The temporary folder is written with an alias on some machines: a short
  // name on the GitHub Windows runner, `/var` -> `/private/var` on macOS.
  const tmp = tmpdir();
  const tmpReal = realpathSync.native(tmp);
  it.runIf(tmpReal !== tmp)(
    'where the machine writes its temporary folder with an alias, an absent child of it is under the resolved folder',
    () => {
      const child = join(tmp, `nodal-real-path-absent-${process.pid}`, 'leaf');
      expect(realPathOf(child)).toBe(
        join(tmpReal, `nodal-real-path-absent-${process.pid}`, 'leaf'),
      );
    },
  );
});

// Windows reads a path in its device form (`\\?\C:\...`, `\\.\C:\...`) as the
// same folder as its plain form. These paths have no meaning on POSIX; what
// is probed for them is proved on any machine by real-path-probes.test.ts.
describe.runIf(process.platform === 'win32')(
  'realPathOf — the device form of a Windows path is the same folder',
  () => {
    it('an absent folder, under an alias or right under the drive, gives the plain answer', () => {
      const drive = base.slice(0, 2);
      for (const p of [join(alias, 'absent'), `${drive}\\nodal-absent-${process.pid}`]) {
        expect(realPathOf(`\\\\?\\${p}`)).toBe(realPathOf(p));
        expect(realPathOf(`\\\\.\\${p}`)).toBe(realPathOf(p));
      }
    });
  },
);

// On POSIX a backslash is a character of a folder's name, never a separator:
// `x\y` and `x/y` are two folders. Windows reads it as a separator, so
// these cases have no meaning there.
describe.runIf(process.platform !== 'win32')(
  'realPathOf — on POSIX, a backslash is a character of the name',
  () => {
    it('an existing folder whose name holds a backslash is itself, directly or through an alias', () => {
      const named = join(target, 'with\\backslash');
      mkdirSync(named);
      expect(realPathOf(named)).toBe(named);
      expect(realPathOf(join(alias, 'with\\backslash'))).toBe(named);
    });

    it('an absent folder under such a folder is under it, directly or through an alias', () => {
      const named = join(target, 'holds\\one');
      mkdirSync(named);
      expect(realPathOf(join(named, 'absent'))).toBe(join(named, 'absent'));
      expect(realPathOf(join(alias, 'holds\\one', 'absent'))).toBe(join(named, 'absent'));
    });

    it('a folder named x\\y and the folder y in x are two folders, with two answers', () => {
      const oneName = join(target, 'x\\y');
      const nested = join(target, 'x', 'y');
      mkdirSync(oneName);
      mkdirSync(nested, { recursive: true });
      expect(realPathOf(oneName)).toBe(oneName);
      expect(realPathOf(nested)).toBe(nested);
      expect(realPathOf(join(alias, 'x\\y'))).toBe(oneName);
      expect(realPathOf(join(alias, 'x\\y', 'absent'))).not.toBe(
        realPathOf(join(alias, 'x', 'y', 'absent')),
      );
    });
  },
);
