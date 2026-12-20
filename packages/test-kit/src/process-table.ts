// process-table.ts — les processus de la machine dont la ligne de commande
// porte un fragment, lus dans la table du système, et l'attente BORNÉE qu'il
// n'y en ait plus aucun (#1267).
//
// POURQUOI. `mustDie` (process-watch.ts) attend UN processus tenu. Un test qui
// démarre un ARBRE (un navigateur et ses enfants : gpu, renderer, utility) et
// n'attend que sa racine laisse les enfants vivre après lui : ils tiennent un
// fichier du profil du test, qui ne peut plus être retiré
// (TEST_PROFILE_NOT_REMOVED, profile-guard.ts). Un arbre se reconnaît à ce que
// tous ses processus portent : un dossier (le profil d'un navigateur) ou un
// marqueur dans leur ligne de commande. « Le test arrête ce qu'il démarre » se
// prouve donc sur ce fragment, pas sur le pid de la racine.
//
// UNE TABLE QUI NE RÉPOND PAS N'EST PAS UNE TABLE VIDE. Sous Windows la lecture
// passe par WMI (Get-CimInstance), qui peut ne pas répondre sous charge. Une
// lecture n'est une réponse que si le programme qui lit SORT EN 0 et, sous
// Windows, écrit sa ligne de fin (END) après la dernière ligne de la table ;
// sinon `processesCarrying` lève PROCESS_TABLE_UNREADABLE. `mustLeaveNoProcess`
// ne rend la main que sur une lecture qui a répondu « aucun » : un budget épuisé
// sur des non-réponses lève, il ne passe jamais au vert.

import { execFile } from 'node:child_process';

export const PROCESS_TABLE_UNREADABLE = 'PROCESS_TABLE_UNREADABLE';
export const PROCESSES_SURVIVED = 'PROCESSES_SURVIVED';

/** Un processus de la table : son pid et sa ligne de commande entière. */
export interface CarryingProcess {
  pid: number;
  commandLine: string;
}

export interface TableReadOptions {
  /** Ce que la lecture de la table peut prendre (15 s par défaut). */
  timeoutMs?: number;
}

export type ProcessTableRead = (
  fragment: string,
  opts?: TableReadOptions,
) => Promise<CarryingProcess[]>;

const END = '__NODAL_PROCESS_TABLE_END__';
const DEFAULT_READ_MS = 15_000;

/** Ce qu'une lecture reçoit au moins, même quand le budget de l'attente est épuisé. */
export const MIN_TABLE_READ_MS = 5_000;

const WINDOWS_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  'Get-CimInstance Win32_Process -Property ProcessId,CommandLine | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }',
  `'${END}'`,
].join('; ');

/** La sortie du programme qui lit la table, et son pid (il est exclu de la réponse). */
function run(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; reader: number | undefined }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          const how = err.killed
            ? `did not answer within ${String(timeoutMs)} ms`
            : `failed: ${err.message.split('\n')[0] ?? ''}`;
          reject(new Error(`${PROCESS_TABLE_UNREADABLE}: the process table (${file}) ${how}`));
          return;
        }
        resolve({ stdout, reader: child.pid });
      },
    );
  });
}

/** `pid<TAB>ligne` ou `pid ligne` → le processus ; une ligne sans pid est ignorée. */
function parse(line: string, separator: RegExp): CarryingProcess | null {
  const m = separator.exec(line);
  if (!m) return null;
  return { pid: Number(m[1]), commandLine: m[2] ?? '' };
}

/**
 * Les processus de la machine (celui-ci excepté) dont la ligne de commande porte
 * `fragment`. Lève PROCESS_TABLE_UNREADABLE quand la table n'a pas répondu.
 */
export async function processesCarrying(
  fragment: string,
  opts: TableReadOptions = {},
): Promise<CarryingProcess[]> {
  if (fragment === '') throw new Error('processesCarrying: an empty fragment names every process');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READ_MS;
  let rows: CarryingProcess[];
  if (process.platform === 'win32') {
    const { stdout: out, reader } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY],
      timeoutMs,
    );
    const lines = out.split(/\r?\n/).filter((l) => l !== '');
    if (lines[lines.length - 1] !== END) {
      throw new Error(
        `${PROCESS_TABLE_UNREADABLE}: the process table (powershell.exe) ended without its last line`,
      );
    }
    rows = lines
      .slice(0, -1)
      .flatMap((l) => parse(l, /^(\d+)\t(.*)$/) ?? [])
      .filter((p) => p.pid !== reader);
  } else {
    const { stdout: out, reader } = await run(
      'ps',
      ['-A', '-ww', '-o', 'pid=', '-o', 'args='],
      timeoutMs,
    );
    rows = out
      .split('\n')
      .flatMap((l) => parse(l, /^\s*(\d+)\s(.*)$/) ?? [])
      .filter((p) => p.pid !== reader);
    if (rows.length === 0) {
      throw new Error(`${PROCESS_TABLE_UNREADABLE}: the process table (ps) listed no process`);
    }
  }
  return rows.filter((p) => p.pid !== process.pid && p.commandLine.includes(fragment));
}

/**
 * Attend, borné par `ms`, qu'AUCUN processus ne porte `fragment`, et fait échouer
 * le test en NOMMANT ceux qui vivent encore (pid, ligne de commande), ou en
 * disant que la table n'a pas répondu. Une lecture commencée reçoit le temps
 * qui reste, et au moins MIN_TABLE_READ_MS : l'attente dure au plus
 * `ms + MIN_TABLE_READ_MS` plus un quart de seconde.
 */
export async function mustLeaveNoProcess(
  fragment: string,
  what: string,
  after: string,
  ms = 10_000,
  read: ProcessTableRead = processesCarrying,
): Promise<void> {
  const started = Date.now();
  const deadline = started + ms;
  let survivors: CarryingProcess[] | null = null;
  let unanswered: string | null = null;
  for (;;) {
    try {
      const found = await read(fragment, {
        timeoutMs: Math.max(deadline - Date.now(), MIN_TABLE_READ_MS),
      });
      if (found.length === 0) return;
      survivors = found;
      unanswered = null;
    } catch (err) {
      unanswered = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.min(250, Math.max(deadline - Date.now(), 0))));
  }
  const waited = Date.now() - started;
  const named =
    survivors === null
      ? ''
      : survivors.map((p) => `pid ${String(p.pid)} (${p.commandLine.slice(0, 200)})`).join(', ');
  if (unanswered !== null) {
    throw new Error(
      `${PROCESS_TABLE_UNREADABLE}: whether ${what} still ran ${String(waited)} ms after ${after} is unknown: ${unanswered}` +
        (named !== '' ? `; last seen alive: ${named}` : ''),
    );
  }
  throw new Error(
    `${PROCESSES_SURVIVED}: ${what} still ran ${String(waited)} ms after ${after}: ${named}`,
  );
}
