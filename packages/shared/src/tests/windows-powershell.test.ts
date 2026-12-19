// windows-powershell.test.ts — the program the start lock and the permission
// reader run, observed at the spawn (#1217): the system's Windows PowerShell
// by its full path, with the shared arguments. node:child_process is spied at
// the boundary; the path is the one this module exports, never a copy.
//
// The start lock reads the platform at each call, so its case runs on every
// machine with the platform set to Windows and the spawn doubled. The
// permission reader decides its platform when it loads: its case runs where
// Windows is real, against the real tool.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync) };
});

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { birthMark, birthMarkSync } from '../owned-lock';
import { _forgetPrivateFoldersForTests, makeFolderPrivate } from '../private-folder';
import {
  PIN_SYSTEM_MODULES,
  windowsPowerShellArgs,
  windowsPowerShellPath,
} from '../windows-powershell';
import { systemToolPath } from '../windows-system-tools';

const PID = 4242;
const BIRTH_SCRIPT = `[System.Diagnostics.Process]::GetProcessById(${PID}).StartTime.ToFileTimeUtc()`;

const realPlatform = process.platform;
function platformIs(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

afterEach(() => {
  platformIs(realPlatform);
  vi.mocked(execFileSync).mockReset();
  vi.mocked(execFile).mockReset();
});

describe('the start lock and the permission reader run the system Windows PowerShell @cap:installer-et-demarrer/moteur', () => {
  it("the start lock's birth marks: every call runs the system's Windows PowerShell by its full path, the pin first", async () => {
    platformIs('win32');
    vi.mocked(execFileSync).mockImplementation((() => '134421082800589226\r\n') as never);
    vi.mocked(execFile).mockImplementation(((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      done: (err: Error | null, stdout: string) => void,
    ) => {
      done(null, '134421082800589226\r\n');
    }) as never);

    expect(birthMarkSync(PID)).toBe('win32:134421082800589226');
    expect(await birthMark(PID)).toBe('win32:134421082800589226');

    const sync = vi.mocked(execFileSync).mock.calls;
    const async_ = vi.mocked(execFile).mock.calls;
    expect(sync.map((c) => [c[0], c[1]])).toEqual([
      [windowsPowerShellPath(), windowsPowerShellArgs(BIRTH_SCRIPT)],
    ]);
    expect(async_.map((c) => [c[0], c[1]])).toEqual([
      [windowsPowerShellPath(), windowsPowerShellArgs(BIRTH_SCRIPT)],
    ]);
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows: the permission reader and writer: every call runs a system tool by its full path, PowerShell with the pin first',
    () => {
      const parent = mkdtempSync(join(tmpdir(), 'nodal-ps-program-'));
      const dir = join(parent, 'home');
      try {
        mkdirSync(dir);
        // Open to Users by what it inherits, so that the write is needed too
        // (an entry set on the folder itself would be refused, not written).
        execFileSync(systemToolPath('icacls.exe'), [parent, '/grant', '*S-1-5-32-545:(OI)(CI)R'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        vi.mocked(execFileSync).mockClear();
        _forgetPrivateFoldersForTests();
        makeFolderPrivate(dir);
        const calls = vi.mocked(execFileSync).mock.calls;
        const programs = calls.map((c) => c[0]);
        // The reading; the folder's three entries set, then its inheritance
        // cut; the reading after.
        expect(programs).toEqual([
          windowsPowerShellPath(),
          systemToolPath('icacls.exe'),
          systemToolPath('icacls.exe'),
          windowsPowerShellPath(),
        ]);
        for (const [file, args, options] of calls) {
          if (file !== windowsPowerShellPath()) continue;
          const given = args as readonly string[];
          expect(given.slice(0, 3)).toEqual(windowsPowerShellArgs('').slice(0, 3));
          expect(given[3]?.startsWith(PIN_SYSTEM_MODULES)).toBe(true);
          expect((options as { env?: NodeJS.ProcessEnv }).env?.['NODAL_WHOAMI']).toBe(
            systemToolPath('whoami.exe'),
          );
        }
      } finally {
        _forgetPrivateFoldersForTests();
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );
});
