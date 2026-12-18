// loopback.ts — what `up` says about the loopback addresses of the ports it serves.
//
// Nodal holds both loopback addresses of the ports a browser reaches by
// `localhost` (@nodal-agents/shared/loopback-twin): each server holds the twin
// of its own port, in its own process (the runner in its entry point, the
// dashboard in apps/web/src/instrumentation.ts). `up` hands each one its port
// and its bind, nothing more (lib/env.ts).
//
// What `up` itself does about the other address is no second branch:
//   - a port is free only when it is free on BOTH addresses (`isPortBindable`):
//     the pre-flight names whoever listens on either one, and the rotation moves
//     a port either one refuses, the same path for ::1 as for 127.0.0.1;
//   - a server that cannot hold its twin exits with a code `up` reads
//     (`ServiceExitedError`, lib/processes.ts), and `up` reads the ports again;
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
