// ports.ts — find available ports for services

import { LOOPBACK_V4, LOOPBACK_V6, probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';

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
  readonly pid: number;
}

/**
 * THE refusal for a port somebody else holds, whatever its address: the
 * pre-flight of `up` throws it, and so does a start a server ended because its
 * port, or the other loopback address of it, was taken meanwhile. One text for
 * both families: a port is free only when it is free on both loopback addresses.
 */
export function portConflictRefusal(
  foreign: readonly ForeignListener[],
  configFile: string,
): string {
  const lines = foreign
    .map(
      (s) => `  - ${s.address}:${s.port} is held by pid ${s.pid}, which Nodal-Agents did not start`,
    )
    .join('\n');
  return (
    `Port conflict with a process that is not ours:\n${lines}\n\n` +
    `  Nodal-Agents will not kill a process it did not start — it could be your own\n` +
    `  work. Stop it yourself, or change the port in ${configFile}.`
  );
}

/**
 * Test whether a port is free for one of Nodal's loopback servers: free on
 * 127.0.0.1 AND on ::1, Nodal holding both addresses of the ports it serves
 * (packages/shared/src/loopback-twin.ts). A port another program holds on ::1
 * only is not free: a browser that reaches `localhost` there would get that
 * program. An absent ::1 (IPv6 turned off) does not count against the port:
 * nobody can listen there.
 *
 * On Windows, a port can be unbindable not because something is listening
 * but because the OS has reserved it (Hyper-V / WinNAT excluded ranges).
 * `netstat` shows no PID, but `listen()` returns EACCES. That's the case
 * this helper catches: it returns false in both "in use" and "reserved"
 * scenarios, so the caller can rotate to a different port.
 */
export async function isPortBindable(port: number): Promise<boolean> {
  if ((await probeLoopbackAddress(LOOPBACK_V4, port)).state !== 'free') return false;
  const v6 = (await probeLoopbackAddress(LOOPBACK_V6, port)).state;
  return v6 === 'free' || v6 === 'absent';
}

/**
 * Find a free port starting from the given preferred port: free in the sense
 * of `isPortBindable`, on both loopback addresses.
 * Tries preferred, then preferred+1, preferred+2, etc., up to maxAttempts.
 */
export async function findFreePort(preferred: number, maxAttempts = 20): Promise<number> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const port = preferred + attempt;
    if (await isPortBindable(port)) return port;
  }
  throw new Error(
    `Could not find a free port after ${maxAttempts} attempts starting at ${preferred}`,
  );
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
