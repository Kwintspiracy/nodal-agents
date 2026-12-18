// windows-powershell.ts — the first statement of every Windows PowerShell
// script Nodal runs (#1057, #1217).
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
// ship with Windows, whoever started Nodal. Both ways Nodal runs PowerShell
// use it: the CLI's process-table reads (apps/cli/src/lib/windows-powershell.ts)
// and the permission reader (private-folder.ts).

/**
 * The first statement of every script: module discovery limited to the system
 * modules of the running PowerShell. `$PSHOME` is an automatic variable, so the
 * statement resolves on whatever Windows runs it.
 */
export const PIN_SYSTEM_MODULES = '$env:PSModulePath = "$PSHOME\\Modules"; ';
