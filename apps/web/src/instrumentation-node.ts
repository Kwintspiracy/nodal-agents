// instrumentation-node.ts — when the dashboard starts: it opens the Nodal
// folder (declared, created, made private, or the start stops), then checks
// the master key against the database before it can encrypt anything.
//
// The dashboard encrypts what a person saves (an LLM key, a connector, an MCP
// server, a credential). `encrypt` uses only a key that a check against the
// database accepted in the same process (packages/secrets, MASTER_KEY_NOT_CHECKED):
// a dashboard started on its own, beside a key that opens nothing in the
// database, would otherwise write secrets no other key can read. The check is
// the start's (packages/db, master-key-guard.ts) without its write: it never
// creates a key.
//
// A failure of the key check does not stop the dashboard from serving: it is
// said here, in the server's log, and every save of a secret is refused until
// the dashboard restarts with a check that passes.

import { acceptMasterKeyFromDatabase, describeUnreadableSecrets } from '@nodal-agents/db';
import type { AnyDrizzleDb } from '@nodal-agents/db';
import { openNodalHome, type OpenedNodalHome } from '@nodal-agents/shared/nodal-instances';

/**
 * Open the Nodal folder, as `up` and the runner do before anything else
 * (packages/shared, openNodalHome): declared, created, made private. Throws
 * `NodalHomeNotPrivateError` when it cannot be private, and the dashboard,
 * started on its own or by `up`, does not start: it writes the config, which
 * carries secrets.
 */
export function openHomeAtStart(env: NodeJS.ProcessEnv = process.env): OpenedNodalHome {
  return openNodalHome(env);
}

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
