// folders-1295.ts — THROWAWAY (measure/1295-folders, never merged). The
// measure #1295 asks for before any code: what giving a first-level folder of
// the Nodal home its own list does to the files ALREADY in it, how long it
// takes, what a pass cut in the middle leaves, and whether the page renderer
// still renders under its own list.
//
// Run by scripts/measure/folders-1295.ps1, one phase per call, each as the
// account the phase needs (tsx, so that the helper of #1217 runs as it is):
//   prepare             first account: the home (its list cut, the account,
//                       SYSTEM, Administrators, and a READ entry for the
//                       second account's group, inheritable, as the
//                       third-party entry measured on a real install), and
//                       the trees in it, each file inheriting that entry;
//   read <label> <tree...>  second account: reads the sample files of each tree;
//   open <tree...>      first account: the helper of #1217 on each tree alone
//                       (`makeFoldersPrivate`), timed;
//   cut <tree> <grant|inherit|main>  first account: the helper's calls (or
//                       main's one call), the one named started and stopped
//                       through its handle in the middle of its walk;
//   repeat-main <tree>  first account: main's call again, whole;
//   next <tree...>      first account, a new process: what the helper does at
//                       the next start;
//   show <tree...>      first account: the lists of a tree, as they are.
// Every answer is one line starting `MEASURE 1295`.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFoldersPrivate } from '../../packages/shared/src/private-folder';

const M = process.env['NODAL_1295_DIR'];
const GROUP_SID = process.env['NODAL_1295_GROUP'];
const GROUP_NAME = process.env['NODAL_1295_GROUP_NAME'];
if (!M || !GROUP_SID || !GROUP_NAME) {
  console.log(
    'MEASURE 1295 ERROR: NODAL_1295_DIR, NODAL_1295_GROUP and NODAL_1295_GROUP_NAME are needed',
  );
  process.exit(2);
}
const HOME = join(M, 'home');
const ICACLS = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');
const POWERSHELL = join(
  process.env['SystemRoot'] ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const SAMPLES = join(M, 'samples.json');
const TIMES = join(M, 'times.json');

/** The trees `prepare` makes, and their number of files. */
const SIZES: Record<string, number> = {
  a: Number(process.env['NODAL_1295_SIZE_A'] ?? 300),
  b10k: Number(process.env['NODAL_1295_SIZE_B10K'] ?? 10_000),
  b100k: Number(process.env['NODAL_1295_SIZE_B100K'] ?? 100_000),
  'cut-grant': Number(process.env['NODAL_1295_SIZE_CUT'] ?? 100_000),
  'cut-inherit': Number(process.env['NODAL_1295_SIZE_CUT'] ?? 100_000),
  'cut-main': Number(process.env['NODAL_1295_SIZE_CUT'] ?? 100_000),
};

const say = (text: string): void => console.log(`MEASURE 1295 ${text}`);

function mySid(): string {
  const out = execFileSync(
    join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    {
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim())?.[1];
  if (sid === undefined) throw new Error(`whoami answered: ${out}`);
  return sid;
}

function sddl(path: string): string {
  try {
    return execFileSync(
      POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Acl -LiteralPath '${path.replace(/'/g, "''")}').Sddl`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
  } catch (e) {
    return `unreadable (${(e as Error).message.split('\n')[0]})`;
  }
}

function icacls(args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync(ICACLS, args, {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1 << 30,
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

/**
 * How many items of the tree (the folder included) carry an entry for the
 * group, as icacls.exe /T prints the lists: one item per line that does not
 * start with a space, its further entries on the lines below.
 */
function carrying(tree: string): { items: number; withGroup: number; inherited: number } {
  const { out } = icacls([tree, '/T', '/C', '/Q']);
  let items = 0;
  let withGroup = 0;
  let inherited = 0;
  let current = { group: false, inh: false };
  const close = (): void => {
    if (current.group) withGroup += 1;
    if (current.inh) inherited += 1;
  };
  for (const line of out.split(/\r?\n/)) {
    if (line.trim() === '' || /^Successfully processed|^Failed processing/.test(line)) continue;
    if (!/^\s/.test(line)) {
      if (items > 0) close();
      items += 1;
      current = { group: false, inh: false };
    }
    if (line.includes(`\\${GROUP_NAME}:`)) {
      current.group = true;
      if (line.includes(`\\${GROUP_NAME}:(I)`)) current.inh = true;
    }
  }
  if (items > 0) close();
  return { items, withGroup, inherited };
}

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((x, y) =>
    x.name < y.name ? -1 : 1,
  )) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

function samplesOf(tree: string): Record<string, string> {
  const files: string[] = [];
  walk(tree, files);
  if (files.length === 0) return {};
  const deepest = files.reduce((a, b) => (b.split('\\').length > a.split('\\').length ? b : a));
  return {
    first: files[0]!,
    middle: files[Math.floor(files.length / 2)]!,
    last: files[files.length - 1]!,
    deepest,
  };
}

function readJson(file: string): Record<string, unknown> {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
    : {};
}

function saveSamples(tree: string): Record<string, string> {
  const all = readJson(SAMPLES) as Record<string, Record<string, string>>;
  all[tree] = samplesOf(join(HOME, tree));
  writeFileSync(SAMPLES, JSON.stringify(all, null, 2));
  return all[tree]!;
}

function describeTree(label: string, tree: string): void {
  const dir = join(HOME, tree);
  say(`${label} ${tree}: folder list ${sddl(dir)}`);
  const all = readJson(SAMPLES) as Record<string, Record<string, string>>;
  for (const [kind, file] of Object.entries(all[tree] ?? {})) {
    say(`${label} ${tree}: ${kind} file list ${sddl(file)}`);
  }
  const c = carrying(dir);
  say(
    `${label} ${tree}: ${c.withGroup} of ${c.items} items carry an entry for the second account's group (${c.inherited} of them inherited)`,
  );
}

/** Make `n` empty files under `dir`, 1 000 per folder, two levels deep. */
function makeTree(dir: string, n: number): void {
  mkdirSync(dir);
  for (let i = 0; i < n; i += 1) {
    const sub = join(dir, `d${Math.floor(i / 1000)}`, `e${Math.floor((i % 1000) / 100)}`);
    if (i % 100 === 0) mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `f${i}.txt`), `file ${i}\n`);
  }
}

const [phase, ...args] = process.argv.slice(2);
const me = mySid();

async function main(): Promise<void> {
  switch (phase) {
    case 'prepare': {
      mkdirSync(HOME, { recursive: true });
      const set = icacls([
        HOME,
        '/inheritance:r',
        '/grant:r',
        `*${me}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
        `*${GROUP_SID}:(OI)(CI)RX`,
      ]);
      say(`premise: the home's list set (exit ${set.code}): ${sddl(HOME)}`);
      for (const [tree, n] of Object.entries(SIZES)) {
        const started = Date.now();
        makeTree(join(HOME, tree), n);
        saveSamples(tree);
        say(`premise: ${tree}: ${n} files made in ${Date.now() - started} ms`);
      }
      describeTree('premise', 'a');
      break;
    }
    case 'read': {
      const [label, ...trees] = args;
      const all = readJson(SAMPLES) as Record<string, Record<string, string>>;
      for (const tree of trees) {
        for (const [kind, file] of Object.entries(all[tree] ?? {})) {
          let result: string;
          try {
            readFileSync(file);
            result = 'READ';
          } catch (e) {
            result = (e as NodeJS.ErrnoException).code ?? 'error';
          }
          say(
            `read ${label} ${tree} ${kind}: the second account ${result === 'READ' ? 'READ the file' : `is refused (${result})`}`,
          );
        }
      }
      break;
    }
    case 'open': {
      const times = readJson(TIMES) as Record<string, number>;
      for (const tree of args) {
        const dir = join(HOME, tree);
        if (!(tree in (readJson(SAMPLES) as object))) saveSamples(tree);
        const files = Object.values(readJson(SAMPLES)[tree] as object).length;
        const started = Date.now();
        let outcome: string;
        try {
          const done = makeFoldersPrivate([{ dir }]);
          outcome = `${done.changes.length} change(s), ${done.readers.length} reader(s) said`;
        } catch (e) {
          outcome = `REFUSED: ${(e as Error).message.split('\n')[0]}`;
        }
        const ms = Date.now() - started;
        times[tree] = ms;
        say(
          `open ${tree} (${SIZES[tree] ?? `${files} sampled`} files): the helper of #1217 took ${ms} ms (read, two calls, read again): ${outcome}`,
        );
        describeTree('open', tree);
      }
      writeFileSync(TIMES, JSON.stringify(times, null, 2));
      break;
    }
    case 'cut': {
      const [tree, which] = args as [string, 'grant' | 'inherit' | 'main'];
      const dir = join(HOME, tree);
      const grant = [
        dir,
        '/grant:r',
        `*${me}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
      ];
      const inherit = [dir, '/inheritance:r'];
      const main = [dir, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`];
      // One call's walk, estimated from the measured opening of b100k (two
      // calls and two readings): half of it, scaled to this tree's size.
      const times = readJson(TIMES) as Record<string, number>;
      const call = ((times['b100k'] ?? 20_000) / 2) * ((SIZES[tree] ?? 100_000) / SIZES['b100k']!);
      const delay = Math.max(200, Math.round(call * 0.4));
      if (which === 'inherit') {
        const t = Date.now();
        const r = icacls(grant);
        say(`cut ${tree}: /grant:r first, whole: exit ${r.code} in ${Date.now() - t} ms`);
      }
      const callArgs = which === 'grant' ? grant : which === 'inherit' ? inherit : main;
      const started = Date.now();
      const child = spawn(ICACLS, callArgs, { windowsHide: true, stdio: 'ignore' });
      const end = await new Promise<string>((resolveEnd) => {
        const timer = setTimeout(() => {
          // Through the child's handle (libuv), never a number.
          child.kill();
        }, delay);
        child.on('exit', (code, signal) => {
          clearTimeout(timer);
          resolveEnd(
            signal !== null
              ? `stopped through its handle (${signal})`
              : `ended by itself (exit ${code})`,
          );
        });
      });
      say(
        `cut ${tree}: ${which === 'main' ? "main's one call (/inheritance:r /grant:r)" : which === 'grant' ? 'the /grant:r call' : 'the /inheritance:r call'} ${end} after ${Date.now() - started} ms (stop asked at ${delay} ms)`,
      );
      describeTree('cut', tree);
      break;
    }
    case 'show': {
      for (const tree of args) describeTree('show', tree);
      break;
    }
    case 'repeat-main': {
      const [tree] = args as [string];
      const dir = join(HOME, tree);
      const t = Date.now();
      const r = icacls([dir, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`]);
      say(`repeat-main ${tree}: main's call again, whole: exit ${r.code} in ${Date.now() - t} ms`);
      describeTree('repeat-main', tree);
      break;
    }
    case 'next': {
      for (const tree of args) {
        const dir = join(HOME, tree);
        const started = Date.now();
        let outcome: string;
        try {
          const done = makeFoldersPrivate([{ dir }]);
          outcome =
            done.changes.length === 0
              ? 'NOTHING changed: the folder was read private and accepted'
              : `${done.changes.length} change(s): ${done.changes.map((c) => `${c.before} -> ${c.after}`).join('; ')}`;
        } catch (e) {
          outcome = `REFUSED: ${(e as Error).message.split('\n')[0]}`;
        }
        say(`next ${tree}: the helper at the next start, ${Date.now() - started} ms: ${outcome}`);
        describeTree('next', tree);
      }
      break;
    }
    default:
      say(`ERROR: phase not understood: ${phase ?? '(none)'}`);
      process.exit(2);
  }
}

main().catch((e: unknown) => {
  say(`ERROR: ${(e as Error).stack ?? String(e)}`);
  process.exit(1);
});
