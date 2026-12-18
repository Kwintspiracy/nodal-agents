// windows-powershell-program.test.ts — the program the CLI's PowerShell reads
// run, observed at the spawn (#1217): the system's Windows PowerShell by its
// full path, with the shared arguments. execa is doubled at the boundary; the
// path is the one the shared module exports, never a copy of it here.

import { describe, expect, it, vi } from 'vitest';

vi.mock('execa', () => ({
  execa: vi.fn(() => Promise.resolve({ stdout: 'out', stderr: '', exitCode: 0, timedOut: false })),
}));

import { execa } from 'execa';
import {
  windowsPowerShellArgs,
  windowsPowerShellPath,
} from '@nodal-agents/shared/windows-powershell';
import { runWindowsPowerShell } from '../lib/windows-powershell.ts';

describe('the CLI runs the system Windows PowerShell @cap:installer-et-demarrer/moteur', () => {
  it("every call runs the system's Windows PowerShell by its full path, with the shared arguments", async () => {
    const result = await runWindowsPowerShell('Get-Date', 1_234);
    expect(result).toEqual({ stdout: 'out', stderr: '', exitCode: 0, timedOut: false });
    expect(vi.mocked(execa).mock.calls).toEqual([
      [
        windowsPowerShellPath(),
        windowsPowerShellArgs('Get-Date'),
        { reject: false, timeout: 1_234, windowsHide: true },
      ],
    ]);
    expect(windowsPowerShellPath()).toMatch(
      /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/,
    );
  });
});
