// instrumentation-node.ts — the dashboard checks the master key against the
// database before it can encrypt anything.
//
// The dashboard encrypts what a person saves (an LLM key, a connector, an MCP
// server, a credential). `encrypt` uses only a key that a check against the
// database accepted in the same process (packages/secrets, MASTER_KEY_NOT_CHECKED):
// a dashboard started on its own, beside a key that opens nothing in the
// database, would otherwise write secrets no other key can read. The check is
// the start's (packages/db, master-key-guard.ts) without its two writes: it
// never creates a key and never writes the check value.
//
// A failure does not stop the dashboard from serving: it is said here, and
// every save of a secret is refused with its code until it is fixed.

import { acceptMasterKeyFromDatabase, describeUnreadableSecrets } from '@nodal-agents/db';
import type { AnyDrizzleDb } from '@nodal-agents/db';

export async function checkMasterKeyAtStart(db?: AnyDrizzleDb): Promise<void> {
  try {
    const report = await acceptMasterKeyFromDatabase(db ?? (await import('./lib/server')).getDb());
    if (report.unreadable.length > 0)
      console.warn(`[secrets] ${describeUnreadableSecrets(report)}`);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    console.error(
      `[secrets] ${typeof code === 'string' ? `${code}: ` : ''}${err instanceof Error ? err.message : String(err)}\n` +
        'The dashboard saves no secret until this is fixed.',
    );
  }
}
