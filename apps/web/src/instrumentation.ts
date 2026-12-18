// instrumentation.ts — what the dashboard does once, when its server starts
// (Next.js calls `register` before serving). The Node.js part lives in its own
// file so that the Edge build never sees the database driver.

export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] === 'nodejs') {
    const { startDashboard } = await import('./instrumentation-node');
    // The Nodal folder, then the master key: a refusal ends the process
    // (instrumentation-node.ts), and the dashboard never serves without them.
    await startDashboard({ exit: (code) => process.exit(code), log: console });
  }
}
