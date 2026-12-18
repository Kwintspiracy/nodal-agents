// MESURE #1217, branche de mesure seulement (jamais fusionnée) : poser les
// droits du dossier de Nodal avec icacls.exe au lieu de .NET, dans les deux
// modes de langage. Lancé par .github/workflows/ci-windows.yml de cette
// branche, sur un runner jetable : rien de ceci ne tourne sur un poste.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  windowsPowerShellArgs,
  windowsPowerShellPath,
} from '@nodal-agents/shared/windows-powershell';

const phase = process.argv[2] ?? '?';
const say = (what: string, verdict: string): void => console.log(`[${phase}] ${what}: ${verdict}`);
const sys = (name: string): string =>
  win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
const ICACLS = sys('icacls.exe');
const WHOAMI = sys('whoami.exe');
const USERS = 'S-1-5-32-545';

function ps(script: string, env: Record<string, string> = {}, timeout = 600_000): string {
  return execFileSync(windowsPowerShellPath(), windowsPowerShellArgs(script), {
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function icacls(args: string[], timeout = 600_000): { ms: number; out: string; error?: string } {
  const t = Date.now();
  try {
    const out = execFileSync(ICACLS, args, {
      encoding: 'utf-8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    });
    return { ms: Date.now() - t, out: out.replace(/\s+/g, ' ').trim() };
  } catch (e) {
    const err = e as { code?: string; stderr?: string; stdout?: string; message: string };
    return {
      ms: Date.now() - t,
      out: String(err.stdout ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
      error: `${err.code ?? ''} ${String(err.stderr ?? err.message)
        .replace(/\s+/g, ' ')
        .trim()}`,
    };
  }
}

/** SDDL of each path, in one PowerShell call (Get-Acl passes in both modes). */
function sddl(paths: string[]): string[] {
  const out = ps(
    'foreach ($p in ($env:M_PATHS -split "`n")) { if (Test-Path -LiteralPath $p) { (Get-Acl -LiteralPath $p).Sddl } else { "-" } }',
    { M_PATHS: paths.join('\n') },
  );
  return out.split(/\r?\n/);
}
let SID = '';
/** The access list, with the alias SDDL writes for a built-in Administrator account put back to its SID. */
const dacl = (s: string): string => {
  const d = s.slice(s.indexOf('D:'));
  return SID.endsWith('-500') ? d.split(';;;LA)').join(`;;;${SID})`) : d;
};

/** Count the files under `dir` whose list still lets Users in. */
function stillOpen(dir: string): string {
  const out = ps(
    '$n = 0; $t = 0; Get-ChildItem -LiteralPath $env:M_DIR -Recurse -Force | ForEach-Object { $t++; if ((Get-Acl -LiteralPath $_.FullName).Sddl -match ";;;BU\\)") { $n++ } }; "$n of $t"',
    { M_DIR: dir },
  );
  return out;
}

/** The list file icacls /restore reads: name line, SDDL line, UTF-16LE. */
function aclFile(scratch: string, lines: [string, string][], bom: boolean): string {
  const file = join(scratch, `acl-${Math.random().toString(16).slice(2)}.txt`);
  const text = lines.map(([n, s]) => `${n}\r\n${s}\r\n`).join('');
  const body = Buffer.from(text, 'utf16le');
  writeFileSync(file, bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body, {
    flag: 'wx',
  });
  return file;
}

function openUp(path: string): void {
  const r = icacls([path, '/grant', `*${USERS}:(OI)(CI)(RX)`]);
  if (r.error) throw new Error(`grant failed on ${path}: ${r.error}`);
}

function many(dir: string, dirs: number, files: number): void {
  for (let d = 0; d < dirs; d++) {
    const sub = join(dir, `d${d}`);
    mkdirSync(sub);
    for (let f = 0; f < files; f++) writeFileSync(join(sub, `f${f}.txt`), 'x');
  }
}

/** The .NET write of today (full language only), for comparison. */
function dotnetPrivate(dir: string, files: string[], sid: string): number {
  const t = Date.now();
  ps(
    [
      '$ErrorActionPreference = "Stop"',
      '$a = [System.Security.AccessControl.DirectorySecurity]::new(); $a.SetSecurityDescriptorSddlForm($env:M_ACL, "Access"); [System.IO.DirectoryInfo]::new($env:M_DIR).SetAccessControl($a)',
      'foreach ($f in ($env:M_RESET -split "`n")) { if ($f) { $s = [System.Security.AccessControl.FileSecurity]::new(); $s.SetSecurityDescriptorSddlForm("D:AI", "Access"); [System.IO.FileInfo]::new($f).SetAccessControl($s) } }',
    ].join('; '),
    { M_ACL: target(sid), M_DIR: dir, M_RESET: files.join('\n') },
  );
  return Date.now() - t;
}

const target = (sid: string): string => `D:PAI(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;

function main(): void {
  const mode = ps('$ExecutionContext.SessionState.LanguageMode');
  say('language mode of the child', mode);
  if (phase === 'constrained' && mode !== 'ConstrainedLanguage') {
    console.log(`[${phase}] the mode is not active: this measurement proves nothing`);
    process.exit(1);
  }
  const full = mode === 'FullLanguage';

  // The account, by whoami.exe: from node, and from inside PowerShell.
  const direct = execFileSync(WHOAMI, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf-8',
    windowsHide: true,
  }).trim();
  const inside = ps('& $env:M_WHOAMI /user /fo csv /nh', { M_WHOAMI: WHOAMI });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(direct)?.[1] ?? '';
  say('whoami from node', JSON.stringify(direct));
  say('whoami inside PowerShell', JSON.stringify(inside));
  SID = sid;
  say('SID parsed', sid);

  // Where the list file is written: a new folder under the temporary folder.
  const scratch = mkdtempSync(join(tmpdir(), 'nodal-acl-'));
  say('scratch folder list', sddl([scratch])[0] ?? '?');

  for (const [label, folderName, fileName] of [
    ['plain names', 'nodal', 'config.json'],
    ['names with space, accent, %, &', 'Nodal é 100% & co', 'cfg é&%x.json'],
  ] as const) {
    for (const bom of [false, true]) {
      const parent = mkdtempSync(join(tmpdir(), 'icacls-'));
      const dir = join(parent, folderName);
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'b.txt'), 'x');
      writeFileSync(join(dir, 'sub', 'a.txt'), 'x');
      const cfg = join(dir, fileName);
      const key = join(dir, 'secrets.key');
      writeFileSync(cfg, '{}');
      writeFileSync(key, 'k');
      openUp(dir);
      for (const f of [cfg, key]) {
        const r = icacls([f, '/grant', `*${USERS}:(R)`]);
        if (r.error) throw new Error(r.error);
      }
      const tag = `${label}, list file ${bom ? 'with' : 'without'} BOM`;
      say(`${tag}: before, folder`, dacl(sddl([dir])[0] ?? ''));

      // a. the folder's exact list, by /restore from its parent.
      const file = aclFile(scratch, [[folderName, target(sid)]], bom);
      const r = icacls([parent, '/restore', file]);
      rmSync(file);
      say(
        `${tag}: /restore folder`,
        `${r.ms} ms ${r.error ? `ERROR ${r.error}` : 'ok'} | ${r.out}`,
      );
      const [folderAfter, bAfter, subAfter, aAfter] = sddl([
        dir,
        join(dir, 'b.txt'),
        join(dir, 'sub'),
        join(dir, 'sub', 'a.txt'),
      ]);
      say(
        `${tag}: a. folder after`,
        `${dacl(folderAfter ?? '')} | equals today's list: ${dacl(folderAfter ?? '') === target(sid)}`,
      );
      // b. what the folder held already.
      say(`${tag}: b. b.txt after`, dacl(bAfter ?? ''));
      say(`${tag}: b. sub after`, dacl(subAfter ?? ''));
      say(`${tag}: b. sub\\a.txt after`, dacl(aAfter ?? ''));

      // c. a secret file back to what it inherits: /reset, and /restore "D:AI".
      const reset = icacls([cfg, '/reset']);
      say(
        `${tag}: c. /reset ${fileName}`,
        `${reset.ms} ms ${reset.error ? `ERROR ${reset.error}` : 'ok'}`,
      );
      const file2 = aclFile(scratch, [['secrets.key', 'D:AI']], bom);
      const r2 = icacls([dir, '/restore', file2]);
      rmSync(file2);
      say(
        `${tag}: c. /restore D:AI secrets.key`,
        `${r2.ms} ms ${r2.error ? `ERROR ${r2.error}` : 'ok'}`,
      );
      const [cfgAfter, keyAfter] = sddl([cfg, key]);
      say(`${tag}: c. ${fileName} after /reset`, dacl(cfgAfter ?? ''));
      say(`${tag}: c. secrets.key after /restore D:AI`, dacl(keyAfter ?? ''));

      // The same folder made private the .NET way, for comparison.
      if (full) {
        const twin = join(parent, `${folderName} twin`);
        mkdirSync(join(twin, 'sub'), { recursive: true });
        writeFileSync(join(twin, 'b.txt'), 'x');
        writeFileSync(join(twin, 'sub', 'a.txt'), 'x');
        const tcfg = join(twin, fileName);
        writeFileSync(tcfg, '{}');
        openUp(twin);
        icacls([tcfg, '/grant', `*${USERS}:(R)`]);
        dotnetPrivate(twin, [tcfg], sid);
        const [tf, tb, ts, ta, tc] = sddl([
          twin,
          join(twin, 'b.txt'),
          join(twin, 'sub'),
          join(twin, 'sub', 'a.txt'),
          tcfg,
        ]);
        say(`${tag}: .NET twin folder`, dacl(tf ?? ''));
        say(
          `${tag}: .NET twin b.txt / sub / sub\\a.txt`,
          `${dacl(tb ?? '')} / ${dacl(ts ?? '')} / ${dacl(ta ?? '')}`,
        );
        say(`${tag}: .NET twin ${fileName}`, dacl(tc ?? ''));
        say(
          `${tag}: same lists as .NET`,
          String(
            dacl(tf ?? '') === dacl(folderAfter ?? '') &&
              dacl(tb ?? '') === dacl(bAfter ?? '') &&
              dacl(ts ?? '') === dacl(subAfter ?? '') &&
              dacl(ta ?? '') === dacl(aAfter ?? '') &&
              dacl(tc ?? '') === dacl(cfgAfter ?? ''),
          ),
        );
      }
      rmSync(parent, { recursive: true, force: true });
    }
  }

  // d. 20,000 files; f. the call cut at a bound.
  for (const cut of [0, 700, 1200]) {
    const parent = mkdtempSync(join(tmpdir(), 'icacls-many-'));
    const dir = join(parent, 'nodal');
    mkdirSync(dir);
    many(dir, 20, 1000);
    openUp(dir);
    say(`20,000 files${cut ? `, cut at ${cut} ms` : ''}: before`, `${stillOpen(dir)} let Users in`);
    const file = aclFile(scratch, [['nodal', target(sid)]], false);
    const r = icacls([parent, '/restore', file], cut || 600_000);
    rmSync(file);
    say(
      `20,000 files${cut ? `, cut at ${cut} ms` : ''}: /restore`,
      `${r.ms} ms ${r.error ? `ERROR ${r.error}` : 'ok'}`,
    );
    say(
      `20,000 files${cut ? `, cut at ${cut} ms` : ''}: folder after`,
      `${dacl(sddl([dir])[0] ?? '')} | today's list: ${dacl(sddl([dir])[0] ?? '') === target(sid)}`,
    );
    say(`20,000 files${cut ? `, cut at ${cut} ms` : ''}: after`, `${stillOpen(dir)} let Users in`);
    rmSync(parent, { recursive: true, force: true });
  }
  if (full) {
    const parent = mkdtempSync(join(tmpdir(), 'dotnet-many-'));
    const dir = join(parent, 'nodal');
    mkdirSync(dir);
    many(dir, 20, 1000);
    openUp(dir);
    say(
      '20,000 files, .NET SetAccessControl',
      `${dotnetPrivate(dir, [], sid)} ms (PowerShell start included)`,
    );
    say('20,000 files, .NET: after', `${stillOpen(dir)} let Users in`);
    rmSync(parent, { recursive: true, force: true });
  }
  rmSync(scratch, { recursive: true, force: true });
}

main();
