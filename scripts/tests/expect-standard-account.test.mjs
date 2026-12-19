// expect-standard-account.test.mjs — the step that makes the standard-account
// job red when the account it runs as is not an ordinary user.

import { describe, expect, it } from 'vitest';
import { standardAccountFaults } from '../expect-standard-account.mjs';

// What whoami.exe printed as the standard account the job creates, on CI
// Windows (run 50441519109); the machine's name replaced.
const STANDARD = [
  '"host\\nodalstd","S-1-5-21-1326781838-1725453237-3268527573-1003"',
  '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
  '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
  '"NT AUTHORITY\\INTERACTIVE","Well-known group","S-1-5-4","Mandatory group, Enabled by default, Enabled group"',
  '"NT AUTHORITY\\Authenticated Users","Well-known group","S-1-5-11","Mandatory group, Enabled by default, Enabled group"',
  '"NT AUTHORITY\\Local account","Well-known group","S-1-5-113","Mandatory group, Enabled by default, Enabled group"',
  '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
  '"SeChangeNotifyPrivilege","Bypass traverse checking","Enabled"',
  '"SeIncreaseWorkingSetPrivilege","Increase a process working set","Disabled"',
].join('\r\n');

describe('expect-standard-account: the job proves something only under an ordinary token', () => {
  it('the standard account measured on CI Windows: no fault', () => {
    expect(standardAccountFaults(STANDARD)).toEqual([]);
  });

  it('an administrator under UAC (built: Administrators for deny only, Medium): no fault, it is an ordinary token too', () => {
    const filtered = STANDARD.replace(
      '"BUILTIN\\Users"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"\r\n"BUILTIN\\Users"',
    );
    expect(standardAccountFaults(filtered)).toEqual([]);
  });

  it('the runner’s own elevated account (built): each reason named', () => {
    const elevated = STANDARD.replace(
      '"host\\nodalstd","S-1-5-21-1326781838-1725453237-3268527573-1003"',
      '"host\\runneradmin","S-1-5-21-1326781838-1725453237-3268527573-500"',
    )
      .replace(
        '"BUILTIN\\Users"',
        '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"\r\n"BUILTIN\\Users"',
      )
      .replace(
        '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
        '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""',
      )
      .replace(
        '"SeIncreaseWorkingSetPrivilege"',
        '"SeBackupPrivilege","Back up files and directories","Disabled"\r\n"SeRestorePrivilege","Restore files and directories","Disabled"\r\n"SeIncreaseWorkingSetPrivilege"',
      );
    expect(standardAccountFaults(elevated)).toEqual([
      'host\\runneradmin is the built-in Administrator (S-1-5-21-1326781838-1725453237-3268527573-500)',
      'Administrators is an enabled group of the token',
      'its integrity level is Mandatory Label\\High Mandatory Level (S-1-16-12288), not Medium',
      'it holds SeBackupPrivilege',
      'it holds SeRestorePrivilege',
    ]);
  });

  it('a privilege held but disabled is still a fault: the account can enable it', () => {
    const one = STANDARD.replace(
      '"SeIncreaseWorkingSetPrivilege"',
      '"SeSecurityPrivilege","Manage auditing and security log","Disabled"\r\n"SeIncreaseWorkingSetPrivilege"',
    );
    expect(standardAccountFaults(one)).toEqual(['it holds SeSecurityPrivilege']);
  });

  it('an output that is not whoami’s (empty, an error): every missing part named, never a pass', () => {
    expect(standardAccountFaults('')).toEqual([
      'no account line (a SID S-1-5-21-…) in the output',
      'no integrity level in the output',
      'no privilege in the output',
    ]);
    expect(standardAccountFaults('ERROR: Access is denied.')).toHaveLength(3);
  });
});
