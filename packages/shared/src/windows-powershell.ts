// windows-powershell.ts — the ONE way Nodal runs Windows PowerShell (#1057,
// #1217): which program, with which arguments, and the first statement of
// every script. Three callers take it from here: the CLI's process-table
// reads (apps/cli/src/lib/windows-powershell.ts, asynchronous, bounded), the
// start lock's birth marks (owned-lock.ts, both forms) and the permission
// reader (private-folder.ts, synchronous, bounded).
//
// WHICH PROGRAM: every call runs the system's Windows PowerShell 5.1 by its
// full path, under %SystemRoot%.
//
// ARGUMENTS: `-NoProfile` (no profile of the person runs), `-NonInteractive`,
// `-Command`. No `-ExecutionPolicy`: an inline command is not a script file,
// and a policy set by Group Policy cannot be overridden from the command line
// anyway.
//
// THE FIRST STATEMENT, the module path:
//
// A cmdlet that is not loaded yet is found by module discovery, which walks
// every directory of PSModulePath, and Windows PowerShell 5.1 inherits that
// variable from whoever started Nodal. Two ways that went wrong, measured:
//   - with PSModulePath absent, 5.1 analyses every module under Program
//     Files: one process-table read took 18 to 25 s on CI Windows (#1057,
//     apps/cli/src/lib/windows-powershell.ts says how it was measured);
//   - started from PowerShell 7, PSModulePath names PowerShell 7's own modules
//     first, and 5.1 finds Get-Acl in a Microsoft.PowerShell.Security it
//     cannot load: the permissions of the Nodal folder could not be read, and
//     Nodal refused to start (CI Windows, a step run from pwsh; #1217).
//
// The pin sets the session's module path to the system modules of the
// PowerShell that runs the script. It is a language statement, so it needs no
// module itself, and every cmdlet after it is found among the modules that
// ship with Windows, whoever started Nodal.
//
// What else the child inherits, and whether it can change an answer
// (measured on Windows 11 for #1217, the permission reader's own lines on a
// folder whose name has an accent):
//   · PSModulePath: it could (PowerShell 7's path made Get-Acl fail); the pin
//     closes it.
//   · PSModuleAnalysisCachePath: how fast discovery is, never what it finds.
//   · PATH: not used to find the program (full path above); the scripts
//     call no external program. Read with PATH empty: same answer.
//   · PSExecutionPolicyPreference (Restricted, AllSigned): same answer; an
//     inline command is not a script file, and the modules it loads ship
//     signed with Windows. Hence no `-ExecutionPolicy` argument.
//   · the working directory: same answer; every path a reader is given is
//     absolute.
//   · the profile: `-NoProfile`.
//   · paths travel in the environment, which Windows keeps in Unicode: a
//     folder name with accents is read as it is.
// Left as limits, not closed here: a language lockdown imposed by Group
// Policy, AppLocker or WDAC (Constrained Language Mode refuses the .NET calls
// the readers make, so a reader FAILS, loudly; not measured, the
// `__PSLockdownPolicy` variable has no effect on this Windows), and the
// console code page of the output (the readers print SIDs, SDDL and numbers,
// all ASCII; only an error's text can come out with its accents mangled).

import { win32 } from 'node:path';

/**
 * The first statement of every script: module discovery limited to the system
 * modules of the running PowerShell. `$PSHOME` is an automatic variable, so the
 * statement resolves on whatever Windows runs it.
 */
export const PIN_SYSTEM_MODULES = '$env:PSModulePath = "$PSHOME\\Modules"; ';

/**
 * The Windows PowerShell 5.1 of this Windows, by its full path. Read at
 * each call: SystemRoot is the environment's (a test points it at a folder
 * without the program, to see a reader whose tool is not there).
 */
export function windowsPowerShellPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return win32.join(
    env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/** The arguments Windows PowerShell is given for `script`, the pin first. */
export function windowsPowerShellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', PIN_SYSTEM_MODULES + script];
}
