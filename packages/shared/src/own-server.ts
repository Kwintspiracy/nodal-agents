// own-server.ts — the address a program of this install calls one of the
// install's own servers on.
//
// THE RULE. A program of the install that calls one of the install's own
// servers (the runner, the dashboard) addresses it by the address that server
// LISTENS on, never by a name. Such a call carries the install's secret (the
// `workerSecret` of config.json), which opens everything in every auth mode.
// A name is resolved by the system: `localhost` may give `::1` first, while
// Nodal's servers listen on IPv4 `127.0.0.1` in the default mode, so a program
// that names it can reach whatever else listens on `::1` at that port and hand
// it the secret.
//
// A wildcard bind (`0.0.0.0`, `::`) answers on the loopback address of its
// family; a specific address answers there only. A name is refused, loudly
// (invariant #4): what it resolves to is exactly what this rule takes out of
// the picture. So is an address a URL cannot carry: `node:net` takes an IPv6
// address with a zone (`fe80::1%eth0`) for an address, the WHATWG URL that
// `fetch` calls refuses it in every spelling. What is checked here is exactly
// what the caller needs: that the address composes into the URL it calls.
//
// The address a BROWSER is given is another matter (launch links, OAuth
// redirect addresses, `NEXT_PUBLIC_APP_URL`): it is not built here.
//
// `node:net` only: exposed by the `@nodal-agents/shared/own-server` subpath,
// never by the index, which client components import.

import { isIP } from 'node:net';

/** A bind or a port that names no address a program can call. */
export class OwnServerAddressError extends Error {
  readonly code = 'OWN_SERVER_ADDRESS_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'OwnServerAddressError';
  }
}

/** The host part of the address a server bound on `bind` answers on, for a URL. */
export function ownServerHost(bind: string): string {
  const family = isIP(bind);
  const host =
    family === 4
      ? bind === '0.0.0.0'
        ? '127.0.0.1'
        : bind
      : family === 6
        ? bind === '::'
          ? '[::1]'
          : `[${bind}]`
        : undefined;
  if (host === undefined || !URL.canParse(`http://${host}/`)) {
    throw new OwnServerAddressError(
      `"${bind}" is not an IP address a URL can carry. A server of this install is called on ` +
        'the address it listens on, never on a name: set its bind to an IP address without a ' +
        'zone (127.0.0.1, 0.0.0.0, ::1, ::).',
    );
  }
  return host;
}

/** `http://<address>:<port>` of a server of this install bound on `bind`. */
export function ownServerUrl(bind: string, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new OwnServerAddressError(`${String(port)} is not a port a server listens on.`);
  }
  return `http://${ownServerHost(bind)}:${port}`;
}

/** The address config.json's `bind` makes both servers listen on. */
export function bindAddress(bind: 'loopback' | 'lan'): '127.0.0.1' | '0.0.0.0' {
  if (bind === 'loopback') return '127.0.0.1';
  if (bind === 'lan') return '0.0.0.0';
  // Unreachable through a parsed config.json (its `bind` is an enum); a value
  // that got around it is refused, never opened to the network as "lan".
  throw new OwnServerAddressError(
    `config.json's bind "${String(bind)}" is neither "loopback" nor "lan".`,
  );
}

/** The address a program of the install calls its runner or its dashboard on. */
export function installServerUrl(
  config: { bind: 'loopback' | 'lan'; ports: { web: number; runner: number } },
  server: 'web' | 'runner',
): string {
  return ownServerUrl(bindAddress(config.bind), config.ports[server]);
}
