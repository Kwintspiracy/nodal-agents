// instrumentation-node.ts — what the dashboard does when it starts, before it
// serves anything: it opens the Nodal folder (declared, created, made private),
// then checks the master key against its database. Either one that fails stops
// the dashboard, as it stops the runner.
//
// The dashboard encrypts what a person saves (an LLM key, a connector, an MCP
// server, a credential). `encrypt` uses only a key that a check against the
// database accepted in the same process (packages/secrets, MASTER_KEY_NOT_CHECKED).
// The check is the runner's (`assertMasterKeyRestorable`, packages/db,
// master-key-guard.ts): the same rule, by the same function. A key that opens
// nothing in the database, no key beside a database that holds secrets, or a
// database that does not answer: the dashboard does not start. No key and a
// database that holds none: the key is created, as the runner would (`up`
// creates it before it starts either of them).
//
// The process ENDS on a refusal, with the code and the reason on stderr: a
// dashboard that served without its check would refuse every save of a secret
// with a generic error, and the person would never see why. Ending it does not
// depend on what the web framework does with an error thrown at start: the
// exit and the log are given by the caller (`register`, instrumentation.ts),
// the form #1258 uses for the dashboard's other start step.

import { assertMasterKeyRestorable, describeUnreadableSecrets } from '@nodal-agents/db';
import type { AnyDrizzleDb } from '@nodal-agents/db';
import { openNodalHome } from '@nodal-agents/shared/nodal-instances';

/** What the start needs from its process: how it ends, and where it writes. */
export interface DashboardStartDeps {
  /** Ends the process with `code`, on a refusal. */
  readonly exit: (code: number) => void;
  /** Where the refusal (`error`, stderr) and the unreadable secrets (`warn`) are written. */
  readonly log: Pick<Console, 'error' | 'warn'>;
}

export interface DashboardStartOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** The database; the dashboard's own when absent. */
  readonly db?: AnyDrizzleDb;
}

/** The refusal as the dashboard's log shows it: its code first, then the reason. */
export function dashboardRefusal(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : String(err);
  return (
    `[nodal] ${typeof code === 'string' && !message.startsWith(`${code}:`) ? `${code}: ` : ''}${message}\n` +
    '[nodal] The dashboard did not start.'
  );
}

/**
 * Open the Nodal folder, then check the master key: everything the dashboard
 * needs before it serves. On a refusal, says it and ends the process.
 */
export async function startDashboard(
  deps: DashboardStartDeps,
  opts: DashboardStartOptions = {},
): Promise<void> {
  try {
    openNodalHome(opts.env ?? process.env);
    const db = opts.db ?? (await import('./lib/server')).getDb();
    const report = await assertMasterKeyRestorable(db);
    if (report.unreadable.length > 0)
      deps.log.warn(`[secrets] ${describeUnreadableSecrets(report)}`);
  } catch (err) {
    deps.log.error(dashboardRefusal(err));
    deps.exit(1);
    throw err;
  }
}
