// complete-lines.ts — lire un fichier de lignes qu'un AUTRE processus est en
// train d'écrire (#1278).
//
// Les faux et les démons des tests ajoutent une ligne par fait (une demande
// reçue, un pid lancé) pendant que le test lit le même fichier. Le lecteur voit
// donc le fichier à n'importe quel instant de l'écriture : créé mais encore
// vide, ou avec une dernière ligne pas encore finie. `received()` du faux SDK
// MXC lisait tout et passait chaque morceau à `JSON.parse` : le fichier vide
// donnait `JSON.parse('')`, « Unexpected end of JSON input », trois CI Windows
// rouges à tort le même jour (runs 50390311886, 50401214608, 50415918644).
// Et la lecture des pids prenait une dernière ligne sans fin de ligne : lue au
// milieu de `1234\n`, elle aurait rendu 123, un autre processus.
//
// Une seule règle, pour tous ces lecteurs : une ligne n'existe qu'une fois sa
// fin de ligne écrite. Ce qui suit la dernière fin de ligne est laissé à la
// lecture suivante. Une ligne COMPLÈTE qui ne se lit pas n'est pas un instant de
// l'écriture : c'est un fichier faux, et une erreur dite, avec son numéro.
//
// Côté écrivain, une ligne n'est jamais coupée par celle d'un autre processus
// tant qu'elle part en UNE écriture en mode ajout (`appendFileSync(f, ligne +
// '\n')`) : sous Windows, Node ouvre alors le fichier avec FILE_APPEND_DATA sans
// FILE_WRITE_DATA (libuv, src/win/fs.c), et chaque écriture va en fin de
// fichier ; sous POSIX, c'est O_APPEND. `complete-lines.test.ts` le mesure avec
// plusieurs écrivains à la fois.

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isPid } from './process-watch';

/** Ce qu'une lecture a trouvé : les lignes complètes, et ce qui s'écrit encore. */
export interface LinesRead {
  /** Le fichier existe-t-il déjà. */
  exists: boolean;
  /** Les lignes complètes, dans l'ordre. */
  lines: string[];
  /** Les octets après la dernière fin de ligne : une ligne en cours d'écriture. */
  pendingBytes: number;
}

/**
 * Lit `file` jusqu'à sa dernière fin de ligne. Un fichier absent ou vide n'a
 * aucune ligne ; ce qui suit la dernière fin de ligne n'est pas encore une
 * ligne, seulement compté, en octets. L'octet 0x0a n'apparaît jamais au milieu
 * d'un caractère UTF-8 : la coupe ne tombe jamais dans un caractère, et un
 * caractère dont seuls les premiers octets sont écrits reste après elle, non lu.
 *
 * UNE seule lecture : un fichier regardé deux fois (existe-t-il, puis son
 * contenu) peut changer entre les deux. « Absent » est la réponse ENOENT de
 * cette lecture ; toute autre erreur est levée telle quelle.
 */
export function readLines(file: string): LinesRead {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, lines: [], pendingBytes: 0 };
    }
    throw err;
  }
  const end = bytes.lastIndexOf(0x0a);
  return {
    exists: true,
    lines: end === -1 ? [] : bytes.subarray(0, end).toString('utf8').split('\n'),
    pendingBytes: bytes.length - (end + 1),
  };
}

/** Les lignes complètes de `file` écrites jusqu'ici, dans l'ordre (voir `readLines`). */
export function completeLines(file: string): string[] {
  return readLines(file).lines;
}

/** Lève en disant le fichier, la ligne et ce qu'elle contient. */
function unreadable(file: string, index: number, line: string, why: string): Error {
  return new Error(
    `${file}, line ${String(index + 1)}: ${why}: ${JSON.stringify(line.slice(0, 200))}`,
  );
}

/**
 * Les lignes complètes `lines` de `file`, lues comme du JSON. Séparé de la
 * lecture pour qu'une attente nourrisse sa décision ET son message d'une seule
 * lecture (`untilLines`).
 */
export function parseJsonLines<T = unknown>(file: string, lines: string[]): T[] {
  return lines.map((line, i) => {
    try {
      return JSON.parse(line) as T;
    } catch (err) {
      throw unreadable(file, i, line, `not JSON (${(err as Error).message})`);
    }
  });
}

/**
 * La ligne `index` de `file`, lue comme un pid du système `platform` (celui du
 * processus, sauf pour les tests) : un entier de 1 à `maxPidOf(platform)` écrit
 * en chiffres décimaux, et rien d'autre ; lève sinon, en nommant la ligne.
 */
export function pidOfLine(
  file: string,
  index: number,
  line: string,
  platform: NodeJS.Platform = process.platform,
): number {
  if (!/^[1-9]\d*$/.test(line) || !isPid(Number(line), platform)) {
    throw unreadable(file, index, line, 'not a pid');
  }
  return Number(line);
}

/** Les lignes complètes `lines` de `file`, lues comme des pids. */
export function parsePidLines(file: string, lines: string[]): number[] {
  return lines.map((line, i) => pidOfLine(file, i, line));
}

/** Chaque ligne complète de `file`, lue comme du JSON. */
export function jsonLines<T = unknown>(file: string): T[] {
  return parseJsonLines<T>(file, completeLines(file));
}

/** Chaque ligne complète de `file`, lue comme un pid (un entier positif). */
export function pidLines(file: string): number[] {
  return parsePidLines(file, completeLines(file));
}

/**
 * Attend que `parse` rende au moins `count` éléments des lignes complètes de
 * `file` : un FAIT, relu toutes les `pollMs`, borné par `timeoutMs`. La borne
 * atteinte, lève en disant ce que la DERNIÈRE lecture a trouvé : le compte, les
 * lignes complètes, et si une ligne s'écrivait encore. Une seule lecture nourrit
 * la décision et le message : ils ne peuvent pas se contredire. Rend ce que
 * `parse` a rendu.
 */
export async function untilLines<T>(
  file: string,
  parse: (file: string, lines: string[]) => T[],
  count: number,
  opts: { what: string; timeoutMs: number; pollMs?: number },
): Promise<T[]> {
  // Une horloge MONOTONE : l'heure du système qu'on avance pendant l'attente la
  // finirait tôt, sur un message disant un temps que personne n'a attendu.
  const started = performance.now();
  for (;;) {
    const seen = readLines(file);
    const got = parse(file, seen.lines);
    if (got.length >= count) return got;
    const waited = Math.round(performance.now() - started);
    if (waited >= opts.timeoutMs) {
      const state = !seen.exists
        ? 'the file was never created'
        : seen.pendingBytes > 0
          ? `a line was being written (${String(seen.pendingBytes)} bytes after the last line end)`
          : 'nothing after the last line end';
      throw new Error(
        `${opts.what}: ${String(got.length)} of ${String(count)} after ${String(waited)} ms in ${file}; ` +
          `complete lines read: ${JSON.stringify(seen.lines.map((l) => l.slice(0, 200)))}; ${state}`,
      );
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 20));
  }
}
