// MESURE #1217, branche de mesure seulement (jamais fusionnée) : poser la
// liste du dossier de Nodal avec icacls.exe SANS fichier de liste
// (/inheritance:r /grant:r, puis /remove:g des autres comptes), dans les deux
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
const GUESTS = 'S-1-5-32-546';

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
    const err = e as { code?: string; status?: number; stderr?: string; stdout?: string; message: string };
    return {
      ms: Date.now() - t,
      out: String(err.stdout ?? '').replace(/\s+/g, ' ').trim(),
      error: `${err.code ?? ''} status ${err.status ?? '?'} ${String(err.stderr ?? err.message)
        .replace(/\s+/g, ' ')
        .trim()}`,
    };
  }
}

function sddl(paths: string[]): string[] {
  const out = ps(
    'foreach ($p in ($env:M_PATHS -split "`n")) { if (Test-Path -LiteralPath $p) { (Get-Acl -LiteralPath $p).Sddl } else { "-" } }',
    { M_PATHS: paths.join('\n') },
  );
  return out.split(/\r?\n/);
}
let SID = '';
const dacl = (s: string): string => {
  const d = s.slice(s.indexOf('D:'));
  return SID.endsWith('-500') ? d.split(';;;LA)').join(`;;;${SID})`) : d;
};
/** The list as a sorted set of entries, plus its flags: order does not grant anything. */
const asSet = (d: string): string => {
  const flags = /^D:([A-Z]*)/.exec(d)?.[1] ?? '';
  const aces = (d.match(/\([^)]*\)/g) ?? []).slice().sort();
  return `${flags} ${aces.join('')}`;
};
const target = (sid: string): string =>
  asSet(`D:PAI(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`);
const grantArgs = (sid: string): string[] => [
  '/inheritance:r',
  '/grant:r',
  `*${sid}:(OI)(CI)F`,
  '*S-1-5-18:(OI)(CI)F',
  '*S-1-5-32-544:(OI)(CI)F',
];

function stillOpen(dir: string): string {
  return ps(
    '$n = 0; $t = 0; Get-ChildItem -LiteralPath $env:M_DIR -Recurse -Force | ForEach-Object { $t++; if ((Get-Acl -LiteralPath $_.FullName).Sddl -match ";;;BU\\)") { $n++ } }; "$n of $t"',
    { M_DIR: dir },
  );
}
function must(r: { error?: string }, what: string): void {
  if (r.error) throw new Error(`${what}: ${r.error}`);
}
function many(dir: string, dirs: number, files: number): void {
  for (let d = 0; d < dirs; d++) {
    const sub = join(dir, `d${d}`);
    mkdirSync(sub);
    for (let f = 0; f < files; f++) writeFileSync(join(sub, `f${f}.txt`), 'x');
  }
}

/** A Nodal folder as an older install may have it: open to Users, inherited AND explicit, a deny, my own entry narrowed. */
function wideFolder(parent: string, name: string, fileName: string): { dir: string; cfg: string; key: string } {
  const dir = join(parent, name);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'b.txt'), 'x');
  writeFileSync(join(dir, 'sub', 'a.txt'), 'x');
  const cfg = join(dir, fileName);
  const key = join(dir, 'secrets.key');
  writeFileSync(cfg, '{}');
  writeFileSync(key, 'k');
  must(icacls([parent, '/grant', `*${USERS}:(OI)(CI)(RX)`]), 'open the parent (inherited)');
  must(icacls([dir, '/grant', `*${USERS}:(OI)(CI)(M)`]), 'open the folder (explicit)');
  must(icacls([dir, '/deny', `*${GUESTS}:(OI)(CI)(W)`]), 'a deny entry');
  must(icacls([dir, '/grant', `*${SID}:(R)`]), 'my own entry, narrowed, explicit');
  for (const f of [cfg, key]) must(icacls([f, '/grant', `*${USERS}:(R)`]), `open ${f}`);
  return { dir, cfg, key };
}

function report(tag: string, dir: string, cfg: string, key: string): void {
  const [f, b, s, a, c, k] = sddl([dir, join(dir, 'b.txt'), join(dir, 'sub'), join(dir, 'sub', 'a.txt'), cfg, key]);
  say(`${tag}: a. folder after`, `${dacl(f ?? '')} | same entries as today's list: ${asSet(dacl(f ?? '')) === target(SID)}`);
  say(`${tag}: b. b.txt / sub / sub\\a.txt after`, `${dacl(b ?? '')} / ${dacl(s ?? '')} / ${dacl(a ?? '')}`);
  say(`${tag}: c. config / key after /reset`, `${dacl(c ?? '')} / ${dacl(k ?? '')}`);
}

function main(): void {
  const mode = ps('$ExecutionContext.SessionState.LanguageMode');
  say('language mode of the child', mode);
  if (phase === 'constrained' && mode !== 'ConstrainedLanguage') {
    console.log(`[${phase}] the mode is not active: this measurement proves nothing`);
    process.exit(1);
  }
  const direct = execFileSync(WHOAMI, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf-8', windowsHide: true }).trim();
  SID = /"(S-1-[0-9-]+)"\s*$/.exec(direct)?.[1] ?? '';
  say('SID parsed', SID);

  for (const [label, name, fileName] of [
    ['plain names', 'nodal', 'config.json'],
    ['names with space, accent, %, &', 'Nodal é 100% & co', 'cfg é&%x.json'],
  ] as const) {
    // Variant 1: one call, /grant:r and /remove:g together.
    {
      const parent = mkdtempSync(join(tmpdir(), 'icacls-g1-'));
      const { dir, cfg, key } = wideFolder(parent, name, fileName);
      const tag = `${label}, one call`;
      say(`${tag}: before`, dacl(sddl([dir])[0] ?? ''));
      const r = icacls([dir, ...grantArgs(SID), '/remove:g', `*${USERS}`]);
      say(`${tag}: icacls`, `${r.ms} ms ${r.error ? `ERROR ${r.error}` : 'ok'} | ${r.out}`);
      for (const f of [cfg, key]) must(icacls([f, '/reset']), `/reset ${f}`);
      report(tag, dir, cfg, key);
      rmSync(parent, { recursive: true, force: true });
    }
    // Variant 2: two calls, the grant (with inheritance removed), then the removal.
    {
      const parent = mkdtempSync(join(tmpdir(), 'icacls-g2-'));
      const { dir, cfg, key } = wideFolder(parent, name, fileName);
      const tag = `${label}, two calls`;
      const r1 = icacls([dir, ...grantArgs(SID)]);
      say(`${tag}: grant`, `${r1.ms} ms ${r1.error ? `ERROR ${r1.error}` : 'ok'} | ${r1.out}`);
      say(`${tag}: between the two calls`, dacl(sddl([dir])[0] ?? ''));
      const r2 = icacls([dir, '/remove:g', `*${USERS}`]);
      say(`${tag}: remove`, `${r2.ms} ms ${r2.error ? `ERROR ${r2.error}` : 'ok'} | ${r2.out}`);
      for (const f of [cfg, key]) must(icacls([f, '/reset']), `/reset ${f}`);
      report(tag, dir, cfg, key);
      rmSync(parent, { recursive: true, force: true });
    }
  }

  // g. A brand new empty folder (as a working folder would be), made private by the grant alone.
  {
    const fresh = mkdtempSync(join(tmpdir(), 'nodal-new-'));
    say('g. new folder before', dacl(sddl([fresh])[0] ?? ''));
    const r = icacls([fresh, ...grantArgs(SID)]);
    say('g. new folder grant', `${r.ms} ms ${r.error ? `ERROR ${r.error}` : 'ok'}`);
    const after = dacl(sddl([fresh])[0] ?? '');
    say('g. new folder after', `${after} | same entries as today's list: ${asSet(after) === target(SID)}`);
    rmSync(fresh, { recursive: true, force: true });
  }

  // d. 20,000 files; f. the call cut at a bound.
  for (const cut of [0, 700, 1200]) {
    const parent = mkdtempSync(join(tmpdir(), 'icacls-many-'));
    const dir = join(parent, 'nodal');
    mkdirSync(dir);
    many(dir, 20, 1000);
    must(icacls([dir, '/grant', `*${USERS}:(OI)(CI)(RX)`]), 'open');
    const t = `20,000 files${cut ? `, cut at ${cut} ms` : ''}`;
    say(`${t}: before`, `${stillOpen(dir)} let Users in`);
    const r = icacls([dir, ...grantArgs(SID), '/remove:g', `*${USERS}`], cut || 600_000);
    say(`${t}: one call`, `${r.ms} ms ${r.error ? `ERROR ${r.error}` : 'ok'}`);
    const f = dacl(sddl([dir])[0] ?? '');
    say(`${t}: folder after`, `${f} | same entries as today's list: ${asSet(f) === target(SID)}`);
    say(`${t}: after`, `${stillOpen(dir)} let Users in`);
    rmSync(parent, { recursive: true, force: true });
  }
}

main();
