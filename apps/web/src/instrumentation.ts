// instrumentation.ts — what the dashboard's server does once, as it starts.
//
// Nodal holds both loopback addresses of the ports it serves
// (@nodal-agents/shared/loopback-twin): the dashboard holds the twin of ITS OWN
// port, in its own process, so the two fall together. Next calls `register()`
// once per server process, before that server handles its first request, in
// the three ways the dashboard is launched (`next dev`, `next start`, the
// package's standalone `server.js`).
//
// Next listens on its address BEFORE it calls `register()`: for a moment
// 127.0.0.1 accepts connections while [::1] is not held yet. No request is
// answered in that moment, since Next makes requests wait for `register()`;
// and with another program on [::1] the process exits without answering one.
// Proved on the real server, in the three launches, by
// src/tests/loopback-twin-first-answer.real.test.ts (CI e2e job).
//
// Its port is the one Next listens on (`PORT`, which Next sets once it
// listens). Its bind is `HOSTNAME`: the standalone server listens there, and
// the launcher hands `next dev` / `next start` the same value as `-H`
// (apps/cli/src/lib/processes.ts). A twin that cannot be held, or is lost
// later, ends the process with a code the launcher reads.

export async function register(): Promise<void> {
  // The proxy and edge routes load this file too, in a runtime with no sockets.
  // Dot notation: the bundler replaces this exact expression at build time, so
  // the import below never reaches an edge bundle.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { holdOwnLoopbackTwin } = await import('@nodal-agents/shared/loopback-twin');
  await holdOwnLoopbackTwin(
    {
      name: 'web',
      port: Number(process.env.PORT),
      bind: process.env.HOSTNAME ?? '',
    },
    { exit: (code) => process.exit(code), log: console },
  );
}
