// instrumentation.ts — what the dashboard's server does once, as it starts,
// before it serves anything. Two steps, in this order:
//
//   1. It opens the Nodal folder, then checks the master key against its
//      database (instrumentation-node.ts). A refusal ends the process: the
//      dashboard never serves without them. That part lives in its own file so
//      that the Edge build never sees the database driver.
//   2. It holds the twin of its own port (below).
//
// Nodal holds both loopback addresses of the ports it serves
// (@nodal-agents/shared/loopback-twin): the dashboard holds the twin of ITS OWN
// port, in its own process, so the two fall together. Next's contract for
// `register()`, as its documentation states it (Next 16.5,
// node_modules/next/dist/docs/app/api-reference/file-conventions/instrumentation.md):
//   "The file exports a `register` function that is called **once** when a new
//   Next.js server instance is initiated, and must complete before the server
//   is ready to handle requests."
// That holds in the three ways the dashboard is launched (`next dev`,
// `next start`, the package's standalone `server.js`).
//
// `next build` does not call it: in Next 16.5 the only callers of
// `ensureInstrumentationRegistered` are the server (`next-server.js`
// `prepareImpl`, `next-dev-server.js`) and the middleware template, which
// runs per request in a server. Measured: five `next build` runs printed no
// `[loopback-twin]` line and took no port (a call without PORT would have
// ended the build with LOOPBACK_TWIN_BAD_PORT, exit 71).
//
// Next listens on its address BEFORE it calls `register()`: for a moment
// 127.0.0.1 accepts connections while [::1] is not held yet. No request is
// answered in that moment, since Next makes requests wait for `register()`;
// and with another program on [::1] the process exits without answering one.
// Proved on the real server, in the three launches, by
// apps/cli/src/tests/loopback-twin-first-answer.real.test.ts (CI e2e job),
// next to the launcher whose environment it gives the dashboard.
//
// Its port is the one Next listens on (`PORT`, which Next sets once it
// listens). Its bind is `HOSTNAME`: the standalone server listens there, and
// the launcher hands `next dev` / `next start` the same value as `-H`
// (apps/cli/src/lib/processes.ts). A twin that cannot be held, or is lost
// later, ends the process with a code the launcher reads.

export async function register(): Promise<void> {
  // The proxy and edge routes load this file too, in a runtime with no sockets.
  // Dot notation: the bundler replaces this exact expression at build time, so
  // the imports below never reach an edge bundle.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const deps = { exit: (code: number) => process.exit(code), log: console };
  const { startDashboard } = await import('./instrumentation-node');
  await startDashboard(deps);
  const { holdOwnLoopbackTwin } = await import('@nodal-agents/shared/loopback-twin');
  await holdOwnLoopbackTwin(
    {
      name: 'web',
      port: Number(process.env.PORT),
      bind: process.env.HOSTNAME ?? '',
    },
    deps,
  );
}
