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
// WHO HOLDS IT: each server, the twin of its own port, in its own process
// (`holdOwnLoopbackTwin`): the runner in its entry point, the dashboard in its
// Next instrumentation hook. As long as a server serves its port on one
// loopback address, the other one is held; the two fall together.
//
// `node:net` only: exposed by the `@nodal-agents/shared/loopback-twin`
// subpath, never by the index, which client components import.

import { connect, createServer, isIP, type Server, type Socket } from 'node:net';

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

/** One twin: listen on `listen`:`port`, relay to `target`:`port`. */
export interface LoopbackTwinSpec {
  readonly port: number;
  readonly listen: LoopbackAddress;
  readonly target: LoopbackAddress;
}

/**
 * The twin a server listening on `bind`:`port` needs: the loopback address it
 * does not answer on, relayed to the one it does. `null` when the bind already
 * answers on both (`::`, a dual-stack socket) or on neither (an address of a
 * network interface, or no address at all: `localhost` reaches it under no
 * loopback address, so there is nothing to double). Never a wildcard: a twin
 * listens on a loopback address only, so it never opens anything to the
 * network. A port no server can listen on is refused, loudly.
 */
export function loopbackTwinOf(bind: string, port: number): LoopbackTwinSpec | null {
  let pair: { listen: LoopbackAddress; target: LoopbackAddress } | null = null;
  if (bind === '127.0.0.1' || bind === '0.0.0.0')
    pair = { listen: LOOPBACK_V6, target: LOOPBACK_V4 };
  else if (bind === '::1') pair = { listen: LOOPBACK_V4, target: LOOPBACK_V6 };
  if (pair === null) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${String(port)} is not a port a server listens on; no loopback twin for it.`);
  }
  return { port, ...pair };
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
  /** Stops the twin and the connections it relays; resolves once it no longer listens. Idempotent. */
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

/**
 * Hold one twin. Resolves once it listens (`held`) or once its address proved
 * absent; rejects with a `LoopbackTwinError` when the address is taken or
 * refused, nothing left listening.
 *
 * `onLost` is called once if the twin stops listening on its own (an error on
 * the listening socket, a close nobody asked for). The relay it carried is gone
 * at that point, and the address with it: the caller says so and acts.
 */
export function holdLoopbackTwin(
  spec: LoopbackTwinSpec,
  opts: { onLost: (spec: LoopbackTwinSpec, cause: Error) => void },
): Promise<HeldLoopbackTwin> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true }, (socket) => relay(socket, spec, sockets));
    let closing = false;
    let lost = false;
    // A stop closes the listening socket AND the connections it relays: a
    // server's `close` alone waits for every connection to end, and a stream
    // (an agent's events, a dev server's reload socket) never does.
    const close = (): Promise<void> =>
      new Promise<void>((done) => {
        closing = true;
        if (!server.listening) return done();
        server.close(() => done());
        for (const s of sockets) s.destroy();
      });
    const onStartError = (err: NodeJS.ErrnoException): void => {
      const reading = addressStateOf(err.code);
      if (reading.state === 'absent') {
        resolve({ spec, state: 'absent', server: null, close: async () => {} });
      } else if (reading.state === 'free') {
        reject(err);
      } else {
        reject(new LoopbackTwinError(spec, reading));
      }
    };
    server.once('error', onStartError);
    server.listen(listenOptions(spec.listen, spec.port), () => {
      server.off('error', onStartError);
      const lose = (cause: Error): void => {
        if (closing || lost) return;
        lost = true;
        opts.onLost(spec, cause);
      };
      server.on('error', (err) => lose(err));
      server.on('close', () => lose(new Error('the twin stopped listening')));
      resolve({ spec, state: 'held', server, close });
    });
  });
}

/**
 * How a server that cannot keep its twin ends, read by its launcher (the CLI's
 * `up`). None is 1 (any crash) nor 77 (the code a `next dev` worker exits with
 * to be restarted).
 */
export const LOOPBACK_TWIN_EXIT_CODES = {
  LOOPBACK_TWIN_IN_USE: 73,
  LOOPBACK_TWIN_UNAVAILABLE: 71,
  LOOPBACK_TWIN_LOST: 74,
} as const;
export type LoopbackTwinExitReason = keyof typeof LOOPBACK_TWIN_EXIT_CODES;

/** The reason an exit code stands for, when it is one of the above. */
export function loopbackTwinExitReason(
  code: number | null | undefined,
): LoopbackTwinExitReason | null {
  for (const [reason, value] of Object.entries(LOOPBACK_TWIN_EXIT_CODES)) {
    if (value === code) return reason as LoopbackTwinExitReason;
  }
  return null;
}

export interface OwnLoopbackTwinDeps {
  /** Ends the process. Injected so a test can watch it instead of dying. */
  exit: (code: number) => void;
  log: Pick<Console, 'warn' | 'error'>;
}

/** The twins this process holds, by address: one per port, whatever calls ask for it. */
const HELD_KEY = Symbol.for('@nodal-agents/shared/loopback-twin:held');
function heldInThisProcess(): Map<string, Promise<HeldLoopbackTwin | null>> {
  const g = globalThis as { [HELD_KEY]?: Map<string, Promise<HeldLoopbackTwin | null>> };
  g[HELD_KEY] ??= new Map();
  return g[HELD_KEY];
}

/**
 * What every Nodal server calls as it starts: hold the twin of ITS OWN port,
 * the one its bind leaves to others, or end the process. The twin lives in the
 * server's process, so the two fall together: a server that stops frees both
 * addresses, and a twin that cannot listen, or stops listening, ends the server.
 *
 *   held / absent  written to the log, and the server goes on;
 *   in use        the process exits LOOPBACK_TWIN_IN_USE: the server does not
 *                 serve while another program answers there in its name;
 *   unavailable   exits LOOPBACK_TWIN_UNAVAILABLE;
 *   lost later    exits LOOPBACK_TWIN_LOST.
 * Machine words only: the launcher is what speaks to a person.
 *
 * Called twice in one process for the same address (a framework that loads its
 * start hook again), it hands back the twin already held: one listener per
 * address, never a second one refused by the first.
 */
export function holdOwnLoopbackTwin(
  server: { readonly name: string; readonly port: number; readonly bind: string },
  deps: OwnLoopbackTwinDeps,
): Promise<HeldLoopbackTwin | null> {
  const spec = loopbackTwinOf(server.bind, server.port);
  if (spec === null) {
    deps.log.warn(
      `[loopback-twin] ${server.name} none: bind "${server.bind}" answers on both loopback addresses or on neither`,
    );
    return Promise.resolve(null);
  }
  const key = formatLoopbackAddress(spec.listen, spec.port);
  const known = heldInThisProcess().get(key);
  if (known !== undefined) return known;
  const where = key;
  const target = formatLoopbackAddress(spec.target, spec.port);
  const attempt = holdLoopbackTwin(spec, {
    onLost: (_spec, cause) => {
      heldInThisProcess().delete(key);
      const code = (cause as NodeJS.ErrnoException).code ?? 'closed';
      deps.log.error(
        `[loopback-twin] ${server.name} LOOPBACK_TWIN_LOST ${where} (${code}); ${server.name} stops`,
      );
      deps.exit(LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_LOST);
    },
  }).then(
    (twin) => {
      deps.log.warn(
        twin.state === 'held'
          ? `[loopback-twin] ${server.name} held ${where} -> ${target}`
          : `[loopback-twin] ${server.name} absent ${where}: this machine has no such address`,
      );
      // A twin closed on purpose is no longer this process's: a later call holds it anew.
      return {
        ...twin,
        close: async () => {
          heldInThisProcess().delete(key);
          await twin.close();
        },
      };
    },
    (err: unknown) => {
      heldInThisProcess().delete(key);
      if (err instanceof LoopbackTwinError) {
        deps.log.error(
          `[loopback-twin] ${server.name} ${err.code} ${where}; ${server.name} does not start`,
        );
        deps.exit(LOOPBACK_TWIN_EXIT_CODES[err.code]);
      } else {
        deps.log.error(`[loopback-twin] ${server.name} could not hold ${where}:`, err);
        deps.exit(LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_UNAVAILABLE);
      }
      return null;
    },
  );
  heldInThisProcess().set(key, attempt);
  return attempt;
}
