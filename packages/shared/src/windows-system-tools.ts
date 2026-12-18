// windows-system-tools.ts — every Windows system tool Nodal runs, by its full
// path under %SystemRoot%\System32 (#1217): Windows PowerShell
// (windows-powershell.ts), whoami.exe and icacls.exe (private-folder.ts).
// One definition, so that no caller spawns a tool by a name looked up in PATH;
// apps/cli/src/tests/windows-powershell.test.ts scans every app and package
// for one.

import { win32 } from 'node:path';

/**
 * The system tool `name` (a file of System32, or a path under it), by its full
 * path. Read at each call: SystemRoot is the environment's, and a test points
 * it at a folder without the tools, to see a reader whose tool is not there.
 */
export function systemToolPath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}
