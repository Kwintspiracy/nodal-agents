// loopback-twin.ts — Nodal holds BOTH loopback addresses of the ports it serves.
//
// THE RULE. Every HTTP port Nodal serves on the loopback that a browser can
// reach by the name `localhost` is held by Nodal on the two loopback
// addresses, `127.0.0.1` and `::1`. A browser is given `http://localhost:<port>`
// (the launch link, the OAuth redirect addresses saved at the providers,
// `APP_URL`), and the system decides which address that name gives first: on
// some machines it is `::1`. A server that listens on one of the two leaves the
// other one to whoever takes it, and that program then receives what the
// browser meant for Nodal.
//
// THE MECHANISM, one for every port: a TWIN listens on the loopback address of
// the other family and relays each connection, byte for byte, to the address
// the server listens on. The server sees the same request: its Host, its
// Origin, its body, an upgrade to a WebSocket, a stream that never ends. So it
// applies the same checks to it. The one thing that changes is the peer
// address the server reads: the twin's connection comes from the loopback
// address the server listens on. Both are this machine; nothing from the
// network ever goes through a twin, since a loopback address is reachable from
// this machine only.
//
// What happens at each address, said and never guessed (invariant #4):
//   held         the twin listens there;
//   absent       this machine has no such address (IPv6 turned off): nobody
//                can listen there, so there is nothing to hold;
//   in use       another socket listens there: the twin does NOT start and
//                the caller is told, since that program is exactly the one
//                this rule keeps out;
//   unavailable  any other refusal (a port the system reserves): told too.
// A twin that stops listening once held is reported to `onLost`: the caller
// decides, it is never silent.
//
// `node:net` only: exposed by the `@nodal-agents/shared/loopback-twin`
// subpath, never by the index, which client components import.

import { connect, createServer, isIP, type Server, type Socket } from 'node:net';
import { z } from 'zod';

/** The two loopback addresses. */
export const LOOPBACK_V4 = '127.0.0.1';
export const LOOPBACK_V6 = '::1';
export type LoopbackAddress = typeof LOOPBACK_V4 | typeof LOOPBACK_V6;

/** What a loopback address is, for one port, at the moment it is asked. */
export type LoopbackAddressState =
  | { readonly state: 'free' }
  | { readonly state: 'in_use' }
  | { readonly state: 'absent'; readonly code: string }
  | { readonly state: 'unavailable'; readonly code: string };

/**
 * What a `listen` refusal says about the address. Pure, so each code's reading
 * is fixed by a test rather than by the machine the suite runs on.
 *
 * EADDRNOTAVAIL: the address is not configured on any interface (IPv6 turned
 * off, or `::1` removed from the loopback). EAFNOSUPPORT: the system has no
 * IPv6 at all. Both mean nobody can listen there.
 */
export function addressStateOf(code: string | undefined): LoopbackAddressState {
  if (code === 'EADDRINUSE') return { state: 'in_use' };
  if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return { state: 'absent', code };
  return { state: 'unavailable', code: code ?? 'UNKNOWN' };
}

function listenOptions(address: string, port: number) {
  // `ipv6Only` keeps a `::1` socket on `::1`; it changes nothing for a
  // specific address, and states that no IPv4 address is taken with it.
  return isIP(address) === 6 ? { host: address, port, ipv6Only: true } : { host: address, port };
}

/** Can a server listen on `address`:`port` right now? Binds, then releases. */
export function probeLoopbackAddress(address: string, port: number): Promise<LoopbackAddressState> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err: NodeJS.ErrnoException) => resolve(addressStateOf(err.code)));
    try {
      server.listen(listenOptions(address, port), () => {
        server.close(() => resolve({ state: 'free' }));
      });
    } catch (err) {
      // An out-of-range port throws before any 'error' event.
      resolve(addressStateOf((err as NodeJS.ErrnoException).code ?? 'ERR_SOCKET_BAD_PORT'));
    }
  });
}

/**
 * The twin a server bound on `bind` needs: the loopback address it does not
 * answer on, and the one it does. `null` when the bind already answers on
 * both (`::`, a dual-stack socket) or on neither (an address of a network
 * interface: `localhost` reaches it under no address, so there is nothing to
 * double). Never a wildcard: a twin listens on a loopback address only, so it
 * never opens anything to the network.
 */
export function loopbackTwinOf(
  bind: string,
): { listen: LoopbackAddress; target: LoopbackAddress } | null {
  if (bind === '127.0.0.1' || bind === '0.0.0.0') {
    return { listen: LOOPBACK_V6, target: LOOPBACK_V4 };
  }
  if (bind === '::1') return { listen: LOOPBACK_V4, target: LOOPBACK_V6 };
  return null;
}

/** One twin: listen on `listen`:`port`, relay to `target`:`port`. */
export const LoopbackTwinSpecSchema = z
  .object({
    port: z.number().int().min(1).max(65535),
    listen: z.enum([LOOPBACK_V4, LOOPBACK_V6]),
    target: z.enum([LOOPBACK_V4, LOOPBACK_V6]),
  })
  .refine((s) => s.listen !== s.target, {
    message: 'a twin listens on the loopback address its server does not use',
  });
export type LoopbackTwinSpec = z.infer<typeof LoopbackTwinSpecSchema>;

export const LoopbackTwinSpecsSchema = z.array(LoopbackTwinSpecSchema);

/**
 * The twins a launcher hands to the process that holds them, as one
 * environment variable. Absent: no twin. Present and unreadable: refused,
 * loudly, rather than read as "no twin".
 */
export function parseLoopbackTwins(raw: string | undefined): LoopbackTwinSpec[] {
  if (raw === undefined || raw === '') return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('LOOPBACK_TWINS is not JSON');
  }
  return LoopbackTwinSpecsSchema.parse(json);
}

/** `[::1]:3000` / `127.0.0.1:3000`, the way a URL writes it. */
export function formatLoopbackAddress(address: string, port: number): string {
  return isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
}

/** The twin could not start: its address is taken, or refused. */
export class LoopbackTwinError extends Error {
  readonly code: 'LOOPBACK_TWIN_IN_USE' | 'LOOPBACK_TWIN_UNAVAILABLE';
  constructor(
    readonly spec: LoopbackTwinSpec,
    readonly reason: Extract<LoopbackAddressState, { state: 'in_use' | 'unavailable' }>,
  ) {
    const where = formatLoopbackAddress(spec.listen, spec.port);
    super(
      reason.state === 'in_use'
        ? `${where} is already in use by another program`
        : `${where} cannot be listened on (${reason.code})`,
    );
    this.name = 'LoopbackTwinError';
    this.code = reason.state === 'in_use' ? 'LOOPBACK_TWIN_IN_USE' : 'LOOPBACK_TWIN_UNAVAILABLE';
  }
}

/** One twin, as held. `server` is null when its address is absent. */
export interface HeldLoopbackTwin {
  readonly spec: LoopbackTwinSpec;
  readonly state: 'held' | 'absent';
  readonly server: Server | null;
}

/** A listening twin and the relayed sockets it carries, so a stop reaches them. */
interface TwinListener {
  readonly twin: HeldLoopbackTwin;
  readonly sockets: Set<Socket>;
}

export interface LoopbackTwins {
  readonly twins: readonly HeldLoopbackTwin[];
  /** Stops every twin; resolves once none listens. Idempotent. */
  close(): Promise<void>;
}

/** Relays one connection to the twin's target, byte for byte, both ways. */
function relay(inbound: Socket, spec: LoopbackTwinSpec, sockets: Set<Socket>): void {
  // Half-open on both legs: a side that finishes sending (FIN) is passed on as
  // such, and the other direction goes on until it finishes too. Each socket
  // closes once both of its directions have ended; `pipe` ends the next leg
  // only after what it still holds was written, so the end of a response is
  // never cut.
  const outbound = connect({ host: spec.target, port: spec.port, allowHalfOpen: true });
  for (const s of [inbound, outbound]) {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  }
  inbound.pipe(outbound);
  outbound.pipe(inbound);
  // A failure on either leg (a reset, a refused target) ends both: the client
  // sees its connection drop, the server sees its client go away, as they
  // would without the twin.
  const abort = (): void => {
    inbound.destroy();
    outbound.destroy();
  };
  inbound.on('error', abort);
  outbound.on('error', abort);
}

function listenTwin(spec: LoopbackTwinSpec): Promise<TwinListener> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true }, (socket) => relay(socket, spec, sockets));
    const onError = (err: NodeJS.ErrnoException): void => {
      const reading = addressStateOf(err.code);
      if (reading.state === 'absent') {
        resolve({ twin: { spec, state: 'absent', server: null }, sockets });
      } else if (reading.state === 'free') {
        reject(err);
      } else {
        reject(new LoopbackTwinError(spec, reading));
      }
    };
    server.once('error', onError);
    server.listen(listenOptions(spec.listen, spec.port), () => {
      server.off('error', onError);
      resolve({ twin: { spec, state: 'held', server }, sockets });
    });
  });
}

/**
 * Hold every twin, or none: when one cannot start, those already listening are
 * closed and the error says which address and why.
 *
 * `onLost` is called once per twin that stops listening on its own (an error on
 * the listening socket, a close nobody asked for). The relay it carried is gone
 * at that point, and the address with it: the caller says so and acts.
 */
export async function holdLoopbackTwins(
  specs: readonly LoopbackTwinSpec[],
  opts: { onLost: (spec: LoopbackTwinSpec, cause: Error) => void },
): Promise<LoopbackTwins> {
  const held: TwinListener[] = [];
  let closing = false;
  // A stop closes the listening sockets AND the connections they relay: a
  // server's `close` alone waits for every connection to end, and a stream
  // (an agent's events, a dev server's reload socket) never does.
  const closeAll = async (): Promise<void> => {
    closing = true;
    await Promise.all(
      held.map(
        ({ twin, sockets }) =>
          new Promise<void>((resolve) => {
            const server = twin.server;
            if (server === null || !server.listening) return resolve();
            server.close(() => resolve());
            for (const s of sockets) s.destroy();
          }),
      ),
    );
  };
  try {
    for (const spec of specs) held.push(await listenTwin(spec));
  } catch (err) {
    await closeAll();
    throw err;
  }
  for (const { twin } of held) {
    const server = twin.server;
    if (server === null) continue;
    let lost = false;
    const lose = (cause: Error): void => {
      if (closing || lost) return;
      lost = true;
      opts.onLost(twin.spec, cause);
    };
    server.on('error', (err) => lose(err));
    server.on('close', () => lose(new Error('the twin stopped listening')));
  }
  return { twins: held.map((h) => h.twin), close: closeAll };
}
