// MESURE #1217, branche de mesure seulement (jamais fusionnée) : ce que font
// les PowerShell que Nodal lance quand la machine impose le mode de langage
// contraint. Lancé par .github/workflows/ci-windows.yml de cette branche, sur
// un runner jetable. Chaque ligne dit : passe, ou échoue avec le message exact.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  windowsPowerShellArgs,
  windowsPowerShellPath,
} from '@nodal-agents/shared/windows-powershell';
import {
  _forgetPrivateFoldersForTests,
  assertPrivateFolder,
  makeFolderPrivate,
} from '@nodal-agents/shared/private-folder';
import { makeNodalHomePrivate } from '@nodal-agents/shared/nodal-instances';
import { birthMark, birthMarkSync, takeOwnedLockSync } from '@nodal-agents/shared/owned-lock';
import { processSnapshotWin } from './src/lib/processes.ts';
import { postgresProcessesForDataDir, queryPidDirectWin } from './src/lib/postgres.ts';

const phase = process.argv[2] ?? '?';
const say = (what: string, verdict: string): void => console.log(`[${phase}] ${what}: ${verdict}`);
const firstLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 900);

function ps(script: string, env: Record<string, string> = {}): string {
  return execFileSync(windowsPowerShellPath(), windowsPowerShellArgs(script), {
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    env: { ...process.env, ...env },
  }).trim();
}

function tryPs(what: string, script: string, env: Record<string, string> = {}): void {
  try {
    say(what, `OK ${JSON.stringify(ps(script, env).slice(0, 200))}`);
  } catch (e) {
    const err = e as { stderr?: string };
    say(what, `FAILED ${JSON.stringify(String(err.stderr ?? firstLine(e)).replace(/\s+/g, ' ').slice(0, 600))}`);
  }
}

/** A folder another group can read: the write is needed to make it private. */
function openFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clm-open-'));
  execFileSync('icacls', [dir, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { windowsHide: true });
  return dir;
}

async function main(): Promise<void> {
  tryPs('language mode of the child', '$ExecutionContext.SessionState.LanguageMode');

  // Each .NET call the readers and the writer make, alone.
  tryPs('WindowsIdentity::GetCurrent().User.Value', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
  tryPs('Get-Acl .Sddl', `(Get-Acl -LiteralPath $env:TEMP).Sddl`);
  tryPs('DirectorySecurity::new()', '$a = [System.Security.AccessControl.DirectorySecurity]::new(); "made"');
  tryPs('FileSecurity::new()', '$s = [System.Security.AccessControl.FileSecurity]::new(); "made"');
  tryPs('DirectoryInfo::new()', '$d = [System.IO.DirectoryInfo]::new($env:TEMP); "made"');
  tryPs('Process::GetProcessById().StartTime', `[System.Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToFileTimeUtc()`);
  // What a form without .NET would use: the tools of the system and cmdlets.
  tryPs('whoami /user /fo csv /nh', '& "$env:SystemRoot\\System32\\whoami.exe" /user /fo csv /nh');
  tryPs('Set-Acl with Get-Acl object', `$d = Join-Path $env:TEMP ('clm-setacl-' + $PID); New-Item -ItemType Directory $d | Out-Null; $a = Get-Acl -LiteralPath $d; $a.SetAccessRuleProtection($true, $true); Set-Acl -LiteralPath $d -AclObject $a; (Get-Acl -LiteralPath $d).Sddl; Remove-Item $d -Recurse -Force`);
  tryPs('Get-CimInstance Win32_Process CreationDate', `(Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}").CreationDate.ToFileTimeUtc()`);

  // The real reader: a folder that is private already (read only).
  _forgetPrivateFoldersForTests();
  const privateDir = mkdtempSync(join(tmpdir(), 'clm-private-'));
  try {
    makeFolderPrivate(privateDir);
    say('makeFolderPrivate on a fresh folder', 'OK');
  } catch (e) {
    say('makeFolderPrivate on a fresh folder', `FAILED ${firstLine(e)}`);
  }
  _forgetPrivateFoldersForTests();
  try {
    assertPrivateFolder(privateDir);
    say('assertPrivateFolder (the reader)', 'OK');
  } catch (e) {
    say('assertPrivateFolder (the reader)', `FAILED ${firstLine(e)}`);
  }

  // The real writer: a folder another group can read.
  _forgetPrivateFoldersForTests();
  const open = openFolder();
  try {
    const changes = makeFolderPrivate(open);
    say('makeFolderPrivate on an open folder (the writer)', `OK, ${changes.length} change(s)`);
  } catch (e) {
    say('makeFolderPrivate on an open folder (the writer)', `FAILED ${firstLine(e)}`);
  }

  // What `up`, `init`, `reset` print: the Nodal folder's check.
  _forgetPrivateFoldersForTests();
  const home = mkdtempSync(join(tmpdir(), 'clm-home-'));
  try {
    makeNodalHomePrivate({ NODALAI_HOME: join(home, '.nodalai') });
    say('makeNodalHomePrivate (what a start checks)', 'OK');
  } catch (e) {
    say('makeNodalHomePrivate (what a start checks)', `FAILED ${firstLine(e)}`);
  }

  // The start lock's birth marks, and two takes of one lock.
  say('birthMarkSync(own pid)', JSON.stringify(birthMarkSync(process.pid)));
  say('birthMark(own pid)', JSON.stringify(await birthMark(process.pid)));
  const lockPath = join(home, 'start.lock');
  try {
    const first = takeOwnedLockSync(lockPath, { purpose: 'measure 1' });
    say('first take of a free lock', `OK, holder mark ${JSON.stringify(first.holder)}`);
    try {
      takeOwnedLockSync(lockPath, { purpose: 'measure 2' });
      say('second take while the first holds it', 'OK (taken twice!)');
    } catch (e) {
      say('second take while the first holds it', `REFUSED ${firstLine(e)}`);
    }
    first.release();
  } catch (e) {
    say('first take of a free lock', `FAILED ${firstLine(e)}`);
  }

  // The CLI's process-table reads.
  try {
    const table = await processSnapshotWin(60_000);
    say('processSnapshotWin', `OK, ${table.size} rows, own row ${JSON.stringify(table.get(process.pid) ?? null)}`);
  } catch (e) {
    say('processSnapshotWin', `FAILED ${firstLine(e)}`);
  }
  try {
    say('queryPidDirectWin(own pid)', JSON.stringify(await queryPidDirectWin(process.pid)));
  } catch (e) {
    say('queryPidDirectWin(own pid)', `FAILED ${firstLine(e)}`);
  }
  try {
    const reading = await postgresProcessesForDataDir(join(home, 'pg'));
    say('postgresProcessesForDataDir', `OK ${JSON.stringify(reading).slice(0, 300)}`);
  } catch (e) {
    say('postgresProcessesForDataDir', `FAILED ${firstLine(e)}`);
  }

  for (const d of [privateDir, open, home]) rmSync(d, { recursive: true, force: true });
}

await main();
