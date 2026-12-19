// ports.ts — find available ports for services

import {
  INSTALL_PORT_ADDRESSES,
  LOOPBACK_V4,
  LOOPBACK_V6,
  probeLoopbackAddress,
  type InstallService,
  type LoopbackAddress,
  type LoopbackAddressState,
  type LoopbackTwinExitReason,
} from '@nodal-agents/shared/loopback-twin';

/** One listening socket as `netstat` shows it: its local address and its pid. */
export interface PortListener {
  /** As netstat writes it: `127.0.0.1`, `0.0.0.0`, `[::1]`, `[::]`. */
  readonly address: string;
  readonly pid: number;
}

/**
 * Every socket listening on `port`, with its address and pid, in netstat's
 * order (IPv4 first). Windows-only, through `netstat -ano`; elsewhere it answers
 * an empty list, which every caller reads as "no measurement".
 */
export async function listenersOnPort(port: number): Promise<PortListener[]> {
  const { execa } = await import('execa');
  const found: PortListener[] = [];
  try {
    const { stdout } = await execa('netstat', ['-ano'], { reject: false });
    for (const line of stdout.split(/\r?\n/)) {
      // "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       14568"
      // "  TCP    [::1]:3000             [::]:0                 LISTENING       14568"
      const m = line.match(/\s+TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/);
      if (m && m[1] && m[2] && m[3] && Number.parseInt(m[2], 10) === port) {
        found.push({ address: m[1], pid: Number.parseInt(m[3], 10) });
      }
    }
  } catch {
    /* ignore — best-effort */
  }
  return found;
}

/**
 * The PID listening on `port`, or null when nothing holds it.
 *
 * Windows-only, through `netstat -ano`. Everywhere else it answers null, which
 * every caller reads as "no measurement", never as "nothing is there" — a port
 * with no pid attributed to it is reported without one rather than next to a
 * configured value (issue #97).
 *
 * Moved here from `up.ts` when the already-running pre-flight needed the same
 * reading: two spellings of one measurement is how the two of them would drift.
 * It is now the first line of `listenersOnPort`, for the same reason.
 */
export async function pidListeningOnPort(port: number): Promise<number | null> {
  return (await listenersOnPort(port))[0]?.pid ?? null;
}

/** A listener on one of the install's ports that Nodal-Agents did not start. */
export interface ForeignListener {
  readonly port: number;
  /** As netstat writes it: `127.0.0.1`, `0.0.0.0`, `[::1]`, `[::]`. */
  readonly address: string;
  /** Null where this system gives no pid for a port (netstat is read on Windows only). */
  readonly pid: number | null;
}

/**
 * THE refusal for a port somebody else holds, whatever its address and
 * whatever the system: the pre-flight of `up` throws it, and so does a start a
 * server ended because its port, or the other loopback address of it, was
 * taken meanwhile. The fact is measured the same way everywhere (a bind on
 * each address the port must be free on, `readInstallPort`); the pid is added
 * where the system gives it.
 */
export function portConflictRefusal(
  foreign: readonly ForeignListener[],
  configFile: string,
): string {
  const lines = foreign.map((s) => heldByLine([`${s.address}:${s.port}`], s.pid)).join('\n');
  return (
    `Port conflict with a process that is not ours:\n${lines}\n\n` +
    `  Nodal-Agents will not kill a process it did not start — it could be your own\n` +
    `  work. Stop it yourself, or change the port in ${configFile}.`
  );
}

/**
 * How the launcher names a program on the install's ports, refused or not:
 * the places it holds (`address:port`), and its pid where the system gives one.
 * One spelling, so the refusal and the notice of `strangersNotice` name a
 * program in the same words.
 */
function heldByLine(places: readonly string[], pid: number | null): string {
  const held = `  - ${places.join(', ')} ${places.length > 1 ? 'are' : 'is'} held by`;
  return pid === null
    ? `${held} a program Nodal-Agents did not start (this system does not say which pid)`
    : `${held} pid ${pid}, which Nodal-Agents did not start`;
}

/** `[::1]` / `127.0.0.1`, the way netstat writes a local address. */
function netstatAddress(address: LoopbackAddress): string {
  return address === LOOPBACK_V4 ? address : `[${address}]`;
}

/** The wildcard of the same family, the way netstat writes it: it covers `address`. */
function netstatWildcardOf(address: LoopbackAddress): string {
  return address === LOOPBACK_V4 ? '0.0.0.0' : '[::]';
}

/**
 * The addresses of INSTALL_PORT_ADDRESSES that `service`'s port must be free
 * on, and that a socket listening on `listenerAddress` (netstat's spelling)
 * takes: that address itself, or the wildcard of its family. Empty when the
 * socket is on an address the table does not require (`[::1]` of the
 * database port, a network address). The pre-flight sweep and the refusal's
 * holder lookup both answer through it, from the same table as
 * `readInstallPort`.
 */
export function installAddressesTakenBy(
  service: InstallService,
  listenerAddress: string,
): LoopbackAddress[] {
  const { served, twin } = INSTALL_PORT_ADDRESSES[service];
  return [served, twin].filter(
    (a): a is LoopbackAddress =>
      a !== null &&
      (listenerAddress === netstatAddress(a) || listenerAddress === netstatWildcardOf(a)),
  );
}

/** A socket listening on one of the install's configured ports. */
export interface InstallPortListener {
  readonly name: InstallService;
  readonly port: number;
  readonly pid: number;
  /** As netstat writes it: `127.0.0.1`, `0.0.0.0`, `[::1]`, `[::]`. */
  readonly address: string;
}

/**
 * Every socket listening on the install's configured ports, on ANY address,
 * with its pid: one entry per (port, pid, address). Windows-only, through
 * `netstat -ano` (`listenersOnPort`); elsewhere an empty list, "no measurement".
 * Any address, because a process of ours on any of them is an orphan to stop;
 * which of them keep `up` from starting is `strangersOnInstallPorts`.
 */
export async function listenersOnInstallPorts(
  ports: Readonly<Record<InstallService, number>>,
): Promise<InstallPortListener[]> {
  const listeners: InstallPortListener[] = [];
  for (const name of Object.keys(INSTALL_PORT_ADDRESSES) as InstallService[]) {
    const port = ports[name];
    for (const { address, pid } of await listenersOnPort(port)) {
      if (listeners.some((l) => l.port === port && l.pid === pid && l.address === address))
        continue;
      listeners.push({ name, port, pid, address });
    }
  }
  return listeners;
}

/**
 * The listeners of the sweep that keep `up` from starting, as the refusal
 * names them: not ours, and on an address the table says that port must be
 * free on (`installAddressesTakenBy`). The others are not passed over: once the
 * ports are final, the plan reads them again, with the system's other source,
 * and `up` says them (`strangersSeenOn`, `answerStrangers`).
 */
export function strangersOnInstallPorts(
  listeners: readonly InstallPortListener[],
  isOurs: (listener: InstallPortListener) => boolean,
): ForeignListener[] {
  return listeners
    .filter((l) => !isOurs(l) && installAddressesTakenBy(l.name, l.address).length > 0)
    .map(({ port, address, pid }) => ({ port, address, pid }));
}

/**
 * A program on one of the install's ports, on an address the table does not
 * require there: `up` starts, and says it.
 */
export interface SeenStranger {
  readonly name: InstallService;
  readonly port: number;
  /** As netstat writes it: `[::1]`, `192.168.1.20`, `[::]`. */
  readonly address: string;
  /** Null where this system gives no pid for a port (netstat is read on Windows only). */
  readonly pid: number | null;
}

/**
 * The loopback addresses of `service`'s port that the table does not require
 * (neither `served` nor `twin`): today `::1` of the database port. The plan
 * binds each one, on every system, to see whether a program holds it.
 */
export function unrequiredLoopbackAddresses(service: InstallService): LoopbackAddress[] {
  const { served, twin } = INSTALL_PORT_ADDRESSES[service];
  const loopback: LoopbackAddress[] = [LOOPBACK_V4, LOOPBACK_V6];
  return loopback.filter((a) => a !== served && a !== twin);
}

/**
 * The programs on `service`'s `port`, on addresses the table does not require
 * there, from the two sources a system may have, as ONE list, one entry per
 * address:
 *   - `measured`, the socket listening there as netstat gives them (Windows;
 *     empty elsewhere), on an address `installAddressesTakenBy` does not count;
 *   - `probed`, the unrequired loopback addresses bound on every system
 *     (`unrequiredLoopbackAddresses`): one found in use is a program there,
 *     without a pid, unless `measured` already names that address or the
 *     wildcard covering it (a socket there is on an unrequired address too:
 *     no required address shares its family, so it is in the list above).
 * Absent (no IPv6 loopback) or refused for another reason is nobody: nothing.
 */
export function strangersSeenOn(
  service: InstallService,
  port: number,
  measured: readonly PortListener[],
  probed: ReadonlyArray<{ address: LoopbackAddress; state: LoopbackAddressState }>,
): SeenStranger[] {
  const seen: SeenStranger[] = measured
    .filter((l) => installAddressesTakenBy(service, l.address).length === 0)
    .map((l) => ({ name: service, port, address: l.address, pid: l.pid }));
  for (const { address, state } of probed) {
    if (state.state !== 'in_use') continue;
    const exact = netstatAddress(address);
    const wildcard = netstatWildcardOf(address);
    if (seen.some((s) => s.address === exact || s.address === wildcard)) continue;
    seen.push({ name: service, port, address: exact, pid: null });
  }
  return seen;
}

/**
 * What `up`'s pre-flight does with the strangers on its final ports, all of
 * them: the ones it does not refuse it says (`say`), then it throws THE
 * refusal if any is refused. Said first, so a refusal never hides them.
 */
export function answerStrangers(
  strangers: {
    readonly refused: readonly ForeignListener[];
    readonly seen: readonly SeenStranger[];
  },
  configFile: string,
  say: (text: string) => void,
): void {
  const notice = strangersNotice(strangers.seen);
  if (notice !== '') say(notice);
  if (strangers.refused.length > 0)
    throw new Error(portConflictRefusal(strangers.refused, configFile));
}

/**
 * What `up` says of the programs it saw on its ports and does not refuse: one
 * line per program (per place where the system gives no pid), named as the
 * refusal names it, then what that changes and what to do. Empty when there
 * are none.
 */
function strangersNotice(seen: readonly SeenStranger[]): string {
  if (seen.length === 0) return '';
  const byProgram = new Map<string, { pid: number | null; places: string[] }>();
  for (const l of seen) {
    const place = `${l.address}:${l.port}`;
    const key = l.pid === null ? `place ${place}` : `pid ${l.pid}`;
    const program = byProgram.get(key) ?? { pid: l.pid, places: [] };
    if (!program.places.includes(place)) program.places.push(place);
    byProgram.set(key, program);
  }
  const served = [...new Set(seen.map((l) => INSTALL_PORT_ADDRESSES[l.name].served))].join(' or ');
  const lines = [...byProgram.values()]
    .map(({ pid, places }) => heldByLine(places, pid))
    .join('\n');
  return (
    `On this install's ports, programs Nodal-Agents did not start, on addresses it does not need:\n` +
    `${lines}\n\n` +
    `  Nodal-Agents connects to these ports on ${served} only and never reaches them.\n` +
    `  A tool that reaches one of these ports by the address above, or by a name such\n` +
    `  as localhost that can lead there, may reach that program instead. Point such a\n` +
    `  tool at ${served}, or stop that program.`
  );
}

/** One configured port, read on every address the table says it must be free on. */
export interface InstallPortReading {
  readonly service: InstallService;
  readonly port: number;
  /** What each address answered, in the table's order. */
  readonly addresses: ReadonlyArray<{ address: LoopbackAddress; state: LoopbackAddressState }>;
  /**
   * The service can start on it: its `served` address is free (the server
   * listens there, or on the 0.0.0.0 that covers it in `lan`),
   * and its twin's address is free or absent (nobody can listen there).
   */
  readonly bindable: boolean;
}

/**
 * Read `port` for `service` on the addresses of INSTALL_PORT_ADDRESSES
 * (packages/shared): web and runner on both loopback addresses, the database on
 * 127.0.0.1 only. The same table decides which servers hold a twin.
 *
 * On Windows, a port can be unbindable not because something is listening
 * but because the OS has reserved it (Hyper-V / WinNAT excluded ranges):
 * `netstat` shows no PID, but `listen()` returns EACCES. That reads
 * `unavailable` here, never `in_use`, and the caller rotates around it.
 */
export async function readInstallPort(
  service: InstallService,
  port: number,
): Promise<InstallPortReading> {
  const { served, twin } = INSTALL_PORT_ADDRESSES[service];
  const addresses: Array<{ address: LoopbackAddress; state: LoopbackAddressState }> = [
    { address: served, state: await probeLoopbackAddress(served, port) },
  ];
  if (twin !== null)
    addresses.push({ address: twin, state: await probeLoopbackAddress(twin, port) });
  const bindable = addresses.every(
    (a) => a.state.state === 'free' || (a.address !== served && a.state.state === 'absent'),
  );
  return { service, port, addresses, bindable };
}

/** Whether `service` can start on `port` right now (`readInstallPort`). */
export async function isPortBindable(service: InstallService, port: number): Promise<boolean> {
  return (await readInstallPort(service, port)).bindable;
}

/**
 * The programs holding addresses of a reading, as the refusal names them: one
 * entry per address another socket listens on, with the pid when netstat gives
 * it (the socket itself, or a wildcard of the same family that covers it).
 */
export async function foreignListenersOf(reading: InstallPortReading): Promise<ForeignListener[]> {
  const taken = reading.addresses.filter((a) => a.state.state === 'in_use');
  if (taken.length === 0) return [];
  const measured = await listenersOnPort(reading.port);
  return taken.map(({ address }) => {
    const exact = netstatAddress(address);
    // The socket on the address itself first, else the wildcard covering it.
    const takers = measured.filter((l) =>
      installAddressesTakenBy(reading.service, l.address).includes(address),
    );
    const holder = takers.find((l) => l.address === exact) ?? takers[0];
    return { port: reading.port, address: exact, pid: holder?.pid ?? null };
  });
}

/**
 * Find a port `service` can start on, from `preferred` upwards: bindable in the
 * sense of `readInstallPort`. Tries preferred, preferred+1, … up to maxAttempts.
 * A port in `reserved` is never answered, free or not: it belongs to another
 * service of the same configuration, which may simply not be started yet.
 */
export async function findFreePort(
  service: InstallService,
  preferred: number,
  maxAttempts = 20,
  reserved: ReadonlySet<number> = new Set(),
): Promise<number> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const port = preferred + attempt;
    if (reserved.has(port)) continue;
    if (await isPortBindable(service, port)) return port;
  }
  throw new Error(
    `Could not find a free port after ${maxAttempts} attempts starting at ${preferred}`,
  );
}

/**
 * What `up` does with the configured ports before it starts anything. Each is
 * read on the addresses the table says it must be free on (`readInstallPort`):
 *   - another program listening on one of them is REFUSED (`foreign`), on every
 *     system, with the address and the pid where the system gives one: never
 *     moved around, since the browser was given that port;
 *   - anything else that keeps it from being listened on (a reservation, a
 *     ghost of our own orphans, `ghostPorts`) MOVES it to a free neighbour
 *     (`moves`), with the pid still holding it when one is measured;
 *   - a program on an address of the port the table does not require is SEEN
 *     (`seen`, `strangersSeenOn`), on the port the service will use, except a
 *     port a ghost of our own orphans still holds. Read here, after the
 *     orphans are stopped and before the database starts, so nothing of ours
 *     listens there yet.
 * ONE decision over the three ports (B38-03, B39-01): a port another service
 * of this configuration is configured on, or was just moved to, is never handed
 * to a second one. Probing one port at a time used to give the web the
 * runner's port, because the runner was not listening yet, and `up` saved it.
 * Nothing is written: the caller says and refuses (`answerStrangers`), or
 * applies the moves and saves them.
 */
export async function planInstallPorts(
  ports: Readonly<Record<InstallService, number>>,
  ghostPorts: ReadonlySet<number>,
): Promise<{
  foreign: ForeignListener[];
  moves: Array<PortRotation & { name: InstallService }>;
  seen: SeenStranger[];
}> {
  const foreign: ForeignListener[] = [];
  const moves: Array<PortRotation & { name: InstallService }> = [];
  const seen: SeenStranger[] = [];
  const reserved = new Set<number>(Object.values(ports));
  for (const name of Object.keys(INSTALL_PORT_ADDRESSES) as InstallService[]) {
    const configured = ports[name];
    const reading = await readInstallPort(name, configured);
    // The port the service will use.
    let port = configured;
    if (!reading.bindable) {
      const holders = ghostPorts.has(configured) ? [] : await foreignListenersOf(reading);
      if (holders.length > 0) {
        foreign.push(...holders);
      } else {
        // WHO still holds it. Asked here, at the moment of the move, because
        // this is the only place that knows the port is being abandoned — and
        // after a hard Ctrl+C with an unreadable process table, the answer is
        // a pid we declined to kill and would otherwise never have mentioned
        // again.
        port = await findFreePort(name, configured + 1, 20, reserved);
        reserved.add(port);
        moves.push({
          name,
          from: configured,
          to: port,
          heldBy: await pidListeningOnPort(configured),
        });
      }
    }
    if (ghostPorts.has(port)) continue;
    const probed: Array<{ address: LoopbackAddress; state: LoopbackAddressState }> = [];
    for (const address of unrequiredLoopbackAddresses(name))
      probed.push({ address, state: await probeLoopbackAddress(address, port) });
    seen.push(...strangersSeenOn(name, port, await listenersOnPort(port), probed));
  }
  return { foreign, moves, seen };
}

/**
 * Who holds the address a server SAID was taken when it ended its start: only
 * an exit LOOPBACK_TWIN_IN_USE says so, and only of that server's own port.
 * Any other exit (a crash, a lost twin, a signal) is reported as itself, never
 * replaced by a port conflict some unrelated program happens to make later.
 * An empty answer (nobody there any more) leaves the server's own exit as the
 * report.
 */
export async function conflictSaidByServer(
  exit: { readonly service: 'web' | 'runner'; readonly twinReason: LoopbackTwinExitReason | null },
  ports: Readonly<Record<InstallService, number>>,
): Promise<ForeignListener[]> {
  if (exit.twinReason !== 'LOOPBACK_TWIN_IN_USE') return [];
  return foreignListenersOf(await readInstallPort(exit.service, ports[exit.service]));
}

export const DEFAULT_PORTS = {
  web: 3000,
  runner: 3001,
  postgres: 25432,
} as const;

/** One configured port that had to be abandoned for a free neighbour. */
export interface PortRotation {
  readonly name: string;
  readonly from: number;
  readonly to: number;
  /**
   * The pid still holding the old port, when a probe measured one. Null when
   * the port is unbindable for another reason — a Windows reservation, a ghost
   * socket bound to a dead pid — and there is nobody to name.
   */
  readonly heldBy: number | null;
}

/**
 * What the user reads when `up` moves to another port.
 *
 * It used to print the move and nothing else, and that hid the more important
 * half (review pass 3 of #114). After a hard Ctrl+C on a machine whose process
 * table will not answer, a recorded child can still hold :3000: every path
 * refuses it, correctly — nothing is killed on an unconfirmed identity — and
 * `up` then rotates around it. The stack comes back on :3001 and the old worker
 * is still there, holding the old port, invisible.
 *
 * Refusing remains the right behaviour. Saying nothing about it is not: the
 * user is the only one who can decide what that pid is, and they cannot decide
 * about a process nobody told them existed.
 */
export function formatPortRotation(changes: readonly PortRotation[]): string[] {
  const lines: string[] = [];
  for (const c of changes) {
    lines.push(`  - ${c.name}: ${c.from} → ${c.to}`);
    if (c.heldBy === null) continue;
    lines.push(
      `    :${c.from} is STILL HELD by pid ${c.heldBy}, which was not stopped: nothing here` +
        ` could confirm what it is.`,
      `    It is left running and the port is abandoned, not freed. Check that pid and stop` +
        ` it yourself if it is ours.`,
    );
  }
  return lines;
}
