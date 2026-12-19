// test-ports.ts — le port qu'on donne à un test pour qu'il y écoute.
//
// Deux promesses, et ce qui tient chacune :
//
// 1. Le port que le système choisit lui-même, pour une connexion sortante ou
//    un bind sur 0, vient de sa plage ÉPHÉMÈRE ; on tire donc dans
//    `TEST_PORT_RANGE`, moins les plages éphémères que CE système déclare,
//    lues et non supposées (Linux `ip_local_port_range`, Windows `netsh … show
//    dynamicport` pour IPv4 et IPv6, macOS `net.inet.ip.portrange`). Avant,
//    le port venait d'un bind sur 0, c'est-à-dire du milieu de cette plage :
//    une connexion sortante pouvait le tenir une seconde, et un test qui
//    jugeait « tenu par un étranger » le trouvait libre l'instant d'après.
//    Ce qui reste : tout programme qui lie lui-même un port de la plage de
//    test (qu'il écoute ou non) entre le tirage et l'écoute du test. Le port
//    est vérifié libre sur les deux adresses locales (127.0.0.1 et ::1) au
//    tirage.
//
// 2. Deux processus de test ne reçoivent jamais le même port. Une réservation
//    par port et par processus, `<port>.<pid>` dans un dossier commun, créée
//    exclusivement AVANT de regarder celles des autres : de deux processus qui
//    réservent le même port, le second voit le premier et renonce (s'ils se
//    croisent, les deux renoncent). Une réservation dont le pid ne tourne plus
//    ne compte pas ; si ce pid a été redonné à un autre processus, elle compte
//    (le port est alors sauté). Personne ne retire celle d'un autre : un processus
//    retire les siennes en sortant, et celles d'un processus tué restent sans
//    effet (quelques octets), plutôt que d'ouvrir une course sur leur retrait.
//    Dans un même processus (fils d'exécution vitest compris, ils partagent le
//    pid), la création exclusive refuse un port déjà donné.
//
// `cluster-lock.ts` ne porte pas la seconde promesse : il sérialise les
// démarrages de clusters de `startOwnRealPostgres`, pas les ports qu'un test
// tire pour un `up` qu'il lance lui-même, et il est rendu dès que le cluster
// répond. `cluster-registry.ts` recense des clusters à arrêter, pas des ports.

import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { sharedTmpdir } from './shared-tmpdir';

export interface PortRange {
  first: number;
  last: number;
}

/**
 * Où l'on tire : sous la plage éphémère par défaut de Linux (32768 et plus),
 * de Windows et de macOS (49152 et plus), au-dessus des ports du produit
 * (3000, 3001, Postgres 25432 par défaut). Une installation aux ports changés
 * est refusée par la liste que l'appelant passe (`installedPorts`).
 */
export const TEST_PORT_RANGE: PortRange = { first: 26_000, last: 32_767 };

/** Le dossier commun des réservations, un par utilisateur (son dossier temporaire). */
export const TEST_PORT_RESERVATIONS: string = join(sharedTmpdir(), 'nodal-agents-test-ports');

const TRIES = 50;

export interface PortDrawDeps {
  range: PortRange;
  /** Les plages éphémères du système. */
  ephemeral: () => readonly PortRange[];
  /** Un entier dans [0, n). */
  random: (n: number) => number;
  /** Le port est-il libre sur 127.0.0.1 ET sur ::1 ? */
  bindable: (port: number) => Promise<boolean>;
  reservations: string;
  isRunning: (pid: number) => boolean;
}

/**
 * Un port pour un test, réservé à ce processus jusqu'à sa sortie, et qui
 * n'est AUCUN de ceux de `avoid`. Au plus cinquante essais, puis un échec
 * nommé plutôt qu'un port qu'on n'a pas le droit de prendre.
 */
export async function pickFreePort(
  avoid: readonly number[] = [],
  deps: Partial<PortDrawDeps> = {},
): Promise<number> {
  const d: PortDrawDeps = {
    range: TEST_PORT_RANGE,
    ephemeral: systemEphemeralRanges,
    random: (n) => Math.floor(Math.random() * n),
    bindable: bindableOnLoopbacks,
    reservations: TEST_PORT_RESERVATIONS,
    isRunning: pidIsRunning,
    ...deps,
  };
  const ephemeral = d.ephemeral();
  const avoided = new Set(avoid);
  const candidates: number[] = [];
  for (let port = d.range.first; port <= d.range.last; port++) {
    if (avoided.has(port)) continue;
    if (ephemeral.some((r) => port >= r.first && port <= r.last)) continue;
    candidates.push(port);
  }
  const refused: string[] = [];
  for (let i = 0; i < TRIES && candidates.length > 0; i++) {
    const port = candidates.splice(d.random(candidates.length), 1)[0]!;
    if (!reserve(port, d)) {
      refused.push(`${port} (reserved)`);
      continue;
    }
    if (!(await d.bindable(port))) {
      release(port, d.reservations);
      refused.push(`${port} (held)`);
      continue;
    }
    return port;
  }
  throw new Error(
    `REAL_POSTGRES_NO_PORT: no port for a test in ${d.range.first}-${d.range.last}, ` +
      `out of the system's ephemeral ranges (${ephemeral.map((r) => `${r.first}-${r.last}`).join(', ') || 'none'}) ` +
      `and of ${avoid.length} port(s) to avoid; refused: ${refused.join(', ') || 'no candidate left'}`,
  );
}

/** Les ports réservés par CE fil d'exécution, retirés à sa sortie. */
const mine = new Map<number, string>();
let exitHookArmed = false;

function reserve(port: number, d: PortDrawDeps): boolean {
  mkdirSync(d.reservations, { recursive: true });
  const name = `${port}.${process.pid}`;
  try {
    closeSync(openSync(join(d.reservations, name), 'wx'));
  } catch (err) {
    // Déjà là sous notre pid : donné à ce processus, ou laissé par un mort
    // dont le pid est revenu. Dans les deux cas, pas pour ce tirage.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  const taken = readdirSync(d.reservations).some((other) => {
    const m = /^(\d+)\.(\d+)$/.exec(other);
    return (
      m !== null &&
      Number(m[1]) === port &&
      Number(m[2]) !== process.pid &&
      d.isRunning(Number(m[2]))
    );
  });
  if (taken) {
    rmSync(join(d.reservations, name), { force: true });
    return false;
  }
  mine.set(port, d.reservations);
  if (!exitHookArmed) {
    exitHookArmed = true;
    process.once('exit', releaseTestPorts);
  }
  return true;
}

function release(port: number, reservations: string): void {
  rmSync(join(reservations, `${port}.${process.pid}`), { force: true });
  mine.delete(port);
}

/** Retire les réservations de ce fil d'exécution (appelé à sa sortie). */
export function releaseTestPorts(): void {
  for (const [port, reservations] of [...mine]) release(port, reservations);
}

function pidIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Libre sur 127.0.0.1 et sur ::1. Une machine sans ::1 n'a personne qui y écoute. */
export async function bindableOnLoopbacks(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1']) {
    const answer = await bindOnce(port, host);
    if (answer === 'held') return false;
    if (answer === 'no-address' && host === '127.0.0.1') {
      throw new Error(`TEST_PORT_NO_LOOPBACK: 127.0.0.1 cannot be bound on this machine`);
    }
  }
  return true;
}

function bindOnce(port: number, host: string): Promise<'free' | 'held' | 'no-address'> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') resolve('held');
      else if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') resolve('no-address');
      else reject(err);
    });
    srv.listen(port, host, () => srv.close(() => resolve('free')));
  });
}

let cachedRanges: readonly PortRange[] | undefined;

/**
 * Les plages éphémères TCP de ce système, lues et jamais supposées. Une
 * lecture qui échoue, ou un système inconnu, est une erreur nommée : tirer
 * sans connaître la plage reviendrait à promettre ce qu'on ne sait pas.
 */
export function systemEphemeralRanges(): readonly PortRange[] {
  cachedRanges ??= readEphemeralRanges(process.platform, {
    run: (cmd, args) =>
      execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 }),
    read: (path) => readFileSync(path, 'utf8'),
  });
  return cachedRanges;
}

export function readEphemeralRanges(
  platform: NodeJS.Platform,
  io: { run: (cmd: string, args: string[]) => string; read: (path: string) => string },
): PortRange[] {
  // Every way the reading fails is this one error, saying what was read and
  // why: a command absent, failing or out of time, a file that cannot be
  // read, an answer that is not two port numbers, a system with no known way.
  const unreadable = (what: string, why: string, cause?: unknown): Error =>
    new Error(`TEST_PORT_RANGE_UNREADABLE: ${what}: ${why}`, { cause });
  const two = (what: string, get: () => string): [number, number] => {
    let text: string;
    try {
      text = get();
    } catch (err) {
      throw unreadable(what, `failed (${(err as Error).message})`, err);
    }
    const n = (text.match(/\d+/g) ?? []).map(Number);
    if (n.length !== 2 || !n.every((p) => p >= 1 && p <= 65_535)) {
      throw unreadable(what, `gave ${JSON.stringify(text.trim())}`);
    }
    return [n[0]!, n[1]!];
  };
  const checked = (what: string, range: PortRange): PortRange => {
    if (range.first > range.last || range.last > 65_535) {
      throw unreadable(what, `gave the range ${range.first}-${range.last}`);
    }
    return range;
  };
  if (platform === 'linux') {
    const file = '/proc/sys/net/ipv4/ip_local_port_range';
    const [first, last] = two(file, () => io.read(file));
    return [checked(file, { first, last })];
  }
  if (platform === 'win32') {
    // Le numéro et le nombre, dans cet ordre, quelle que soit la langue.
    return ['ipv4', 'ipv6'].map((v) => {
      const args = ['int', v, 'show', 'dynamicport', 'tcp'];
      const what = `netsh ${args.join(' ')}`;
      const [start, count] = two(what, () => io.run('netsh', args));
      return checked(what, { first: start, last: start + count - 1 });
    });
  }
  if (platform === 'darwin') {
    const args = ['-n', 'net.inet.ip.portrange.first', 'net.inet.ip.portrange.last'];
    const what = `sysctl ${args.join(' ')}`;
    const [first, last] = two(what, () => io.run('sysctl', args));
    return [checked(what, { first, last })];
  }
  throw unreadable(platform, 'no known way to read its ephemeral ports');
}
