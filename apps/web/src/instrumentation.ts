// instrumentation.ts — what the dashboard does once, when its server starts
// (Next.js calls `register` before serving). The Node.js part lives in its own
// file so that the Edge build never sees the database driver.

export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] === 'nodejs') {
    const { checkMasterKeyAtStart, openHomeAtStart } = await import('./instrumentation-node');
    // Not caught: a Nodal folder that cannot be private stops the dashboard
    // before it serves (Next.js fails its start when `register` throws).
    openHomeAtStart();
    await checkMasterKeyAtStart();
  }
}
