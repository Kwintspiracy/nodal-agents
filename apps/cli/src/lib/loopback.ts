// loopback.ts — what `up` says about the loopback addresses of the ports it serves.
//
// Nodal holds both loopback addresses of the ports a browser reaches by
// `localhost` (@nodal-agents/shared/loopback-twin): each server holds the twin
// of its own port, in its own process (the runner in its entry point, the
// dashboard in apps/web/src/instrumentation.ts). `up` hands each one its port
// and its bind, nothing more (lib/env.ts).
//
// What `up` itself does about the other address is no second branch:
//   - each port is read on the addresses the one table of the install says it
//     must be free on (INSTALL_PORT_ADDRESSES, read by `readInstallPort`): web
//     and runner on both, the database on 127.0.0.1. Another program on any of
//     them is refused, with the address, the same way on every system; a port
//     refused for any other reason is moved;
//   - a server that cannot hold its twin exits with a code `up` reads
//     (`ServiceExitedError`, lib/processes.ts), and `up` reads the ports again
//     the same way, for the same refusal;
//   - a server's own log carries its twin's events as codes and data
//     (LOOPBACK_TWIN_HELD, _ABSENT, _LOST, …); the sentence a person reads
//     about an exit is the CLI's (`ServiceExitedError`);
//   - a machine without an IPv6 loopback is said once, here: nobody can listen
//     there, so there is nothing to hold.

import { LOOPBACK_V6, probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';

/** One line when this machine has no IPv6 loopback, null when it has one. */
export async function ipv6LoopbackNotice(
  probe: typeof probeLoopbackAddress = probeLoopbackAddress,
): Promise<string | null> {
  const v6 = await probe(LOOPBACK_V6, 0);
  if (v6.state !== 'absent') return null;
  return (
    `IPv6 loopback absent on this machine (${v6.code}): ` +
    'nobody can listen on ::1, so Nodal-Agents holds 127.0.0.1 only.'
  );
}
