// MESURE #1217, branche de mesure seulement (jamais fusionnée) : le dossier de
// travail où s'écrit la liste d'icacls /restore. Jonction et lien avec et sans
// /L ; un dossier neuf sous un parent ouvert à un autre compte ; /restore sur
// le dossier lui-même ("."), et un dossier à la racine d'un lecteur (subst).
// Lancé par .github/workflows/ci-windows.yml de cette branche, sur un runner
// jetable : rien de ceci ne tourne sur un poste.
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const USERS = 'S-1-5-32-545';

function ps(script: string, env: Record<string, string> = {}): string {
  return execFileSync(windowsPowerShellPath(), windowsPowerShellArgs(script), {
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  }).trim();
}
function run(file: string, args: string[]): string {
  const t = Date.now();
  try {
    const out = execFileSync(file, args, { encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return `${Date.now() - t} ms ok | ${out.replace(/\s+/g, ' ').trim()}`;
  } catch (e) {
    const err = e as { status?: number; stderr?: string; stdout?: string; message: string };
    return `${Date.now() - t} ms ERROR status ${err.status ?? '?'} | ${String(err.stdout ?? '').replace(/\s+/g, ' ').trim()} | ${String(err.stderr ?? err.message).replace(/\s+/g, ' ').trim()}`;
  }
}
const icacls = (args: string[]): string => run(ICACLS, args);
function sddl(p: string): string {
  try {
    const s = ps('(Get-Acl -LiteralPath $env:M_P).Sddl', { M_P: p });
    return s.slice(s.indexOf('D:'));
  } catch (e) {
    return `unreadable: ${String((e as { stderr?: string }).stderr ?? e).replace(/\s+/g, ' ').slice(0, 200)}`;
  }
}
function owner(p: string): string {
  try {
    const s = ps('(Get-Acl -LiteralPath $env:M_P).Sddl', { M_P: p });
    return s.slice(0, s.indexOf('G:'));
  } catch {
    return '?';
  }
}
function lst(p: string): string {
  try {
    const st = lstatSync(p);
    return `isDirectory ${st.isDirectory()} isSymbolicLink ${st.isSymbolicLink()}`;
  } catch (e) {
    return `lstat ${(e as NodeJS.ErrnoException).code}`;
  }
}

function main(): void {
  const mode = ps('$ExecutionContext.SessionState.LanguageMode');
  say('language mode of the child', mode);
  if (phase === 'constrained' && mode !== 'ConstrainedLanguage') {
    console.log(`[${phase}] the mode is not active: this measurement proves nothing`);
    process.exit(1);
  }
  const who = execFileSync(sys('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf-8', windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(who.trim())?.[1] ?? '';
  const grant = ['/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'];
  const root = mkdtempSync(join(tmpdir(), 'wd-'));
  try {
    // P. A parent whose protected list lets another account modify it.
    const parent = join(root, 'open parent');
    mkdirSync(parent);
    say('P. parent: protect + Users modify', icacls([parent, '/inheritance:d', '/grant', `*${USERS}:(OI)(CI)M`]));
    say('P. parent list', sddl(parent));
    for (const withL of [false, true]) {
      const w = mkdtempSync(join(parent, '.nodal-acl-'));
      say(`P. new folder before${withL ? ' (/L)' : ''}`, sddl(w));
      say(`P. grant${withL ? ' /L' : ''}`, icacls([w, ...(withL ? ['/L'] : []), ...grant]));
      say(`P. new folder after${withL ? ' (/L)' : ''}`, `${owner(w)} ${sddl(w)}`);
    }
    // D. A file put in the new folder before the grant: still there after it.
    {
      const w = mkdtempSync(join(parent, '.nodal-acl-'));
      writeFileSync(join(w, 'planted.txt'), 'x');
      say('D. grant over a planted file', icacls([w, '/L', ...grant]));
      say('D. planted file after', sddl(join(w, 'planted.txt')));
    }
    // J. A junction, and a directory symbolic link, in place of the new folder.
    for (const kind of ['junction', 'dir'] as const) {
      for (const withL of [false, true]) {
        const target = join(root, `target-${kind}-${withL}`);
        mkdirSync(target);
        const link = join(parent, `.nodal-acl-link-${kind}-${withL}`);
        try {
          symlinkSync(target, link, kind);
        } catch (e) {
          say(`J. ${kind} creation`, String((e as Error).message));
          continue;
        }
        say(`J. ${kind}: lstat`, lst(link));
        say(`J. ${kind}: target before`, sddl(target));
        say(`J. ${kind}: grant${withL ? ' /L' : ''}`, icacls([link, ...(withL ? ['/L'] : []), ...grant]));
        say(`J. ${kind}: target after${withL ? ' (/L)' : ''}`, sddl(target));
        say(`J. ${kind}: link itself after${withL ? ' (/L)' : ''}`, sddl(link));
      }
    }
    // S. /restore run on the folder itself, the name line ".".
    for (const name of ['.', '']) {
      const dir = join(root, `self-${name === '.' ? 'dot' : 'empty'}`);
      mkdirSync(dir);
      say(`S. "${name}": open the folder`, icacls([dir, '/grant', `*${USERS}:(OI)(CI)M`]));
      const w = mkdtempSync(join(root, 'list-'));
      const list = join(w, 'list.txt');
      writeFileSync(list, Buffer.from(`${name}\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${sid})\r\n`, 'utf16le'));
      say(`S. "${name}": icacls <folder> /restore`, icacls([dir, '/restore', list]));
      say(`S. "${name}": folder after`, sddl(dir));
    }
    // R. A folder at the root of a drive (subst), /restore from "its parent".
    const real = join(root, 'drive root');
    mkdirSync(real);
    const letter = 'Q:';
    say('R. subst', run(sys('subst.exe'), [letter, real]));
    try {
      const top = `${letter}\\`;
      say('R. root list before', sddl(top));
      say('R. node dirname / basename', `${JSON.stringify(win32.dirname(top))} / ${JSON.stringify(win32.basename(top))}`);
      say('R. open the root', icacls([top, '/grant', `*${USERS}:(OI)(CI)M`]));
      for (const [label, dirArg, name] of [
        ['parent = root, name ""', top, ''],
        ['parent = root, name "."', top, '.'],
        ['parent = root, name "\\\\"', top, '\\'],
        ['parent = "Q:", name ""', letter, ''],
      ] as const) {
        const w = mkdtempSync(join(root, 'rlist-'));
        const list = join(w, 'list.txt');
        writeFileSync(list, Buffer.from(`${name}\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${sid})\r\n`, 'utf16le'));
        say(`R. ${label}: icacls /restore`, icacls([dirArg, '/restore', list]));
        say(`R. ${label}: root after`, sddl(top));
        icacls([top, '/grant', `*${USERS}:(OI)(CI)M`]);
      }
    } finally {
      say('R. subst /d', run(sys('subst.exe'), [letter, '/d']));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
