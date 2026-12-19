// MESURE #1217, branche de mesure seulement (jamais fusionnée) : ce que coûte
// et ce que fait l'ouverture du dossier quand des droits sont à poser, par le
// code du produit (makeFolderPrivate), dans les deux modes de langage. Lancé
// par .github/workflows/ci-windows.yml de cette branche, sur un runner
// jetable : rien de ceci ne tourne sur un poste.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  _forgetPrivateFoldersForTests,
  _setSystemToolTimeoutForTests,
  makeFolderPrivate,
} from '@nodal-agents/shared/private-folder';
import {
  windowsPowerShellArgs,
  windowsPowerShellPath,
} from '@nodal-agents/shared/windows-powershell';

const phase = process.argv[2] ?? '?';
const say = (what: string, verdict: string): void => console.log(`[${phase}] ${what}: ${verdict}`);
const sys = (name: string): string =>
  win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
const ICACLS = sys('icacls.exe');
function ps(script: string, env: Record<string, string> = {}): string {
  return execFileSync(windowsPowerShellPath(), windowsPowerShellArgs(script), {
    encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024,
  }).trim();
}
const dacl = (p: string): string => { const s = ps('(Get-Acl -LiteralPath $env:M_P).Sddl', { M_P: p }); return s.slice(s.indexOf('D:')); };
const open = (p: string): void => { execFileSync(ICACLS, [p, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { stdio: 'ignore', windowsHide: true }); };
const stillOpen = (dir: string): string => ps('$n = 0; $t = 0; Get-ChildItem -LiteralPath $env:M_DIR -Recurse -Force | ForEach-Object { $t++; if ((Get-Acl -LiteralPath $_.FullName).Sddl -match ";;;BU\\)") { $n++ } }; "$n of $t"', { M_DIR: dir });
const work = (dir: string): string => JSON.stringify(readdirSync(dir).filter((n) => n.startsWith('.nodal-acl-')));
function timed(label: string, dir: string, files: string[] = []): void {
  _forgetPrivateFoldersForTests();
  const t = Date.now();
  try {
    const changes = makeFolderPrivate(dir, files);
    say(label, `${Date.now() - t} ms, ${changes.length} change(s): ${changes.map((c) => c.path.slice(-12)).join(', ')}`);
  } catch (e) {
    say(label, `${Date.now() - t} ms REFUSED ${(e as Error).message.slice(0, 400)}`);
  }
}

function main(): void {
  say('language mode of the child', ps('$ExecutionContext.SessionState.LanguageMode'));
  const root = mkdtempSync(join(tmpdir(), 'pm-'));
  try {
    for (let i = 1; i <= 5; i++) {
      const dir = join(root, `small-${i}`);
      mkdirSync(dir);
      const cfg = join(dir, 'config.json');
      writeFileSync(cfg, '{}');
      open(dir);
      execFileSync(ICACLS, [cfg, '/grant', '*S-1-5-32-545:R'], { stdio: 'ignore', windowsHide: true });
      timed(`small folder + config, open, run ${i}`, dir, [cfg]);
      if (i === 1) say('small folder after', `${dacl(dir)} | config ${dacl(cfg)} | working folders left ${work(dir)}`);
    }
    const big = join(root, 'big');
    mkdirSync(big);
    for (let d = 0; d < 20; d++) { const sub = join(big, `d${d}`); mkdirSync(sub); for (let f = 0; f < 1000; f++) writeFileSync(join(sub, `f${f}.txt`), 'x'); }
    open(big);
    timed('20,000 files, open', big);
    say('20,000 files after', `${dacl(big)} | ${stillOpen(big)} let Users in | working folders left ${work(big)}`);
    // Cut at a bound.
    const cut = join(root, 'cut');
    mkdirSync(cut);
    for (let d = 0; d < 20; d++) { const sub = join(cut, `d${d}`); mkdirSync(sub); for (let f = 0; f < 1000; f++) writeFileSync(join(sub, `f${f}.txt`), 'x'); }
    open(cut);
    _setSystemToolTimeoutForTests(1500);
    timed('20,000 files, bound 1500 ms', cut);
    _setSystemToolTimeoutForTests(null);
    say('cut: after', `${dacl(cut)} | ${stillOpen(cut)} let Users in | working folders left ${work(cut)}`);
    timed('cut: next opening, normal bound', cut);
    say('cut: after the next opening', `${dacl(cut)} | ${stillOpen(cut)} let Users in | working folders left ${work(cut)}`);
    // A folder at the root of a drive.
    const real = join(root, 'drive root');
    mkdirSync(real);
    writeFileSync(join(real, 'a.txt'), 'x');
    execFileSync(sys('subst.exe'), ['Q:', real], { windowsHide: true });
    try {
      open('Q:\\');
      timed('Q:\\ (subst), open', 'Q:\\');
      say('Q:\\ after', `${dacl('Q:\\')} | a.txt ${dacl('Q:\\a.txt')} | working folders left ${work('Q:\\')}`);
    } finally {
      execFileSync(sys('subst.exe'), ['Q:', '/d'], { windowsHide: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
main();
