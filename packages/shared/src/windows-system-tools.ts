// windows-system-tools.ts — the full path, under %SystemRoot%\System32, of
// the Windows system tools that read and set the permissions of the Nodal
// folder and the start lock's birth marks (#1217): Windows PowerShell
// (windows-powershell.ts), whoami.exe and icacls.exe (private-folder.ts). One
// definition for those three; apps/cli/src/tests/windows-powershell.test.ts
// scans every app and package for a spawn of one of them by name. The other
// system tools the product runs (taskkill, netstat, schtasks) are not covered
// here: #1287.

import { win32 } from 'node:path';

/**
 * The system tool `name` (a file of System32, or a path under it), by its full
 * path. Read at each call: SystemRoot is the environment's, and a test points
 * it at a folder without the tools, to see a reader whose tool is not there.
 *
 * Without SystemRoot, the folder Windows installs itself in by default. Why a
 * default and not an error: Windows sets SystemRoot for every process, and
 * where it is missing (an environment a caller emptied) the default is right
 * on a standard install; where it is wrong, the tool is not found and that is
 * said, with this path, by the caller (`PRIVATE_FOLDER_TOOL_FAILED`, ENOENT:
 * nodal-instances.test.ts, "a permission tool that is not there"). Nothing is
 * read from a tool that did not run. The tests that play Windows on another
 * system need a path too.
 */
export function systemToolPath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}
