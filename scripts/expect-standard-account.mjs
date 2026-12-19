#!/usr/bin/env node
// expect-standard-account.mjs — refuses a token that is not an ordinary
// user's (#1217).
//
// The CI Windows runner runs as the built-in Administrator, elevated: every
// test of the permission writer passed there with privileges an ordinary
// account does not have (icacls.exe `/restore` needs SeRestorePrivilege; it
// failed with 1300 under a standard account, measured on CI Windows). The job
// that runs those tests as a standard account proves something only while
// that account really is one: this step reads what `whoami /user /groups
// /priv /fo csv /nh` printed AS that account and makes the job red when the
// token holds a privilege that lets a process past an access list, when
// Administrators is an enabled group, or when its integrity level is not
// Medium.
//
// Usage: node scripts/expect-standard-account.mjs <whoami output file>

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Privileges that let a process read, write or change what an access list refuses it. */
export const FORBIDDEN_PRIVILEGES = [
  'SeRestorePrivilege',
  'SeBackupPrivilege',
  'SeSecurityPrivilege',
  'SeTakeOwnershipPrivilege',
  'SeDebugPrivilege',
];
const ADMINISTRATORS = 'S-1-5-32-544';
const MEDIUM = 'S-1-16-8192';

/** The fields of one CSV line of whoami.exe (every field quoted). */
function fields(line) {
  return [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'));
}

/**
 * Why the token whoami.exe described is not an ordinary user's: empty when
 * it is one. The output must hold the account's line, its groups with an
 * integrity label, and its privileges; one missing is a fault, never a pass.
 */
export function standardAccountFaults(text) {
  const rows = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('"'))
    .map(fields);
  const faults = [];
  const user = rows.find((r) => r.length === 2 && /^S-1-5-21-/.test(r[1]));
  if (!user) faults.push('no account line (a SID S-1-5-21-…) in the output');
  else if (/-500$/.test(user[1]))
    faults.push(`${user[0]} is the built-in Administrator (${user[1]})`);
  const groups = rows.filter((r) => r.length === 4);
  const admins = groups.find((r) => r[2] === ADMINISTRATORS);
  if (admins && /(^|, )Enabled group/.test(admins[3])) {
    faults.push('Administrators is an enabled group of the token');
  }
  const label = groups.find((r) => /^S-1-16-/.test(r[2]));
  if (!label) faults.push('no integrity level in the output');
  else if (label[2] !== MEDIUM)
    faults.push(`its integrity level is ${label[0]} (${label[2]}), not Medium`);
  const privileges = rows.filter((r) => r.length === 3 && /^Se\w+Privilege$/.test(r[0]));
  if (privileges.length === 0) faults.push('no privilege in the output');
  for (const [name] of privileges) {
    if (FORBIDDEN_PRIVILEGES.includes(name)) faults.push(`it holds ${name}`);
  }
  return faults;
}

function main() {
  const [path] = process.argv.slice(2);
  if (!path) {
    console.error('Usage: expect-standard-account.mjs <whoami output file>');
    process.exit(2);
  }
  const text = readFileSync(path, 'utf8');
  console.log(text.trim());
  const faults = standardAccountFaults(text);
  if (faults.length > 0) {
    console.error('The account is not an ordinary user, so the job would prove nothing:');
    for (const f of faults) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(
    'The account is an ordinary user: no privilege past an access list, Medium integrity, Administrators not enabled.',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
