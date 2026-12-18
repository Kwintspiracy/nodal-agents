// job/deployment.ts — compute the DeploymentContext injected into every
// agent's system prompt as a `## Runtime` block.
//
// CRITICAL: reads env via process.env DIRECTLY — NOT the `env` proxy from
// ../env.ts. The proxy validates the ENTIRE runner env on first access and
// THROWS if DATABASE_URL (or any required var) is absent. This helper may
// run on paths without full env (cron bootstrap, tool-only invocations), so
// bypassing the proxy is a hard requirement. See: commit fixing execute.ts:835
// for the cron-path regression this pattern caused.

import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { getInstallNotes, entities, eq } from '@nodal-agents/db';
import type { AnyDrizzleDb } from '@nodal-agents/db';
import { resolveTimezone, formatLocalTime, runningNodalVersion } from '@nodal-agents/shared';
import { sandboxLimitCode } from '@nodal-agents/shared/sandbox-settings';
import type { Sandbox } from '@nodal-agents/sandbox';
import type { DeploymentContext } from '@nodal-agents/orchestration';
import { listCodeProjectsForContext } from './code-projects.ts';

/**
 * Map process.platform to a human-readable OS name for the Runtime block.
 */
function detectOs(): string {
  switch (process.platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return process.platform;
  }
}

/**
 * Collect non-internal IPv4 addresses from all network interfaces.
 * Replicates apps/web/src/lib/network.ts getLanAddresses() locally
 * (no cross-app imports allowed per architecture rules).
 */
function getLanAddresses(): string[] {
  const ifaces = networkInterfaces();
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal) {
        out.push(iface.address);
      }
    }
  }
  return out;
}

/**
 * Compute the DeploymentContext for this runner instance.
 *
 * Reads env via process.env directly (see module-level CRITICAL note).
 * Performs a single DB read for operator install notes.
 * `timezone` is always resolved (stored zone, else the server's): the prompt's
 * "now" and the dates of the replayed turns (#650) are read in it.
 */
export async function getDeploymentContext(
  db: AnyDrizzleDb,
  entityId: string | undefined,
  /**
   * The sandbox the run's commands go through (#1243): its status is the ONE
   * source of the limits the `## Runtime` block says to the agent. A job
   * passes its scope's (`jobProcessScope(job.id).sandbox`), a chat turn the
   * process's (`defaultSandbox()`).
   */
  sandbox: Sandbox,
): Promise<DeploymentContext & { timezone: string; localTime: string }> {
  // Determine network mode from BIND env var. '0.0.0.0' or '::' = LAN.
  const bind = process.env['BIND'] ?? '127.0.0.1';
  const networkMode: 'loopback' | 'lan' = bind === '0.0.0.0' || bind === '::' ? 'lan' : 'loopback';

  const authMode = process.env['AUTH_MODE'] ?? 'local-trust';

  // Passed by the launcher from the installed package (#454). Absent on a
  // runner started by hand: the Runtime block then says it is unknown.
  const version = runningNodalVersion();

  const lanAddresses = networkMode === 'lan' ? getLanAddresses() : undefined;

  // Containerized: check for /.dockerenv (Docker standard) or explicit env flag.
  const containerized =
    existsSync('/.dockerenv') || !!process.env['NODALAI_CONTAINER'] || undefined;

  // Guard: entity_settings table may not exist on older installs (pre-migration
  // 0055). A missing table is not a fatal error — just omit install notes
  // gracefully. Install notes are entity-scoped (M-2, audit #2): without an
  // entityId we have no isolation boundary to read against, so we omit them
  // rather than fall back to a global value that could leak across entities.
  const installNotes = entityId ? await getInstallNotes(db, entityId).catch(() => '') : '';

  // Workspace timezone (authoritative for "now" + scheduling). Stored on the
  // entity, captured from the browser at onboarding; null → server's zone.
  let storedTz: string | null = null;
  if (entityId) {
    const [row] = await db
      .select({ timezone: entities.timezone })
      .from(entities)
      .where(eq(entities.id, entityId))
      .catch(() => [] as { timezone: string | null }[]);
    storedTz = row?.timezone ?? null;
  }
  const timezone = resolveTimezone(storedTz);
  const localTime = formatLocalTime(timezone, new Date());

  // Les projets de code de l'espace + leurs détenteurs (décision Quentin
  // 25/08) : sans eux, un agent qui reçoit « modifie l'app X » cherche à
  // l'aveugle au lieu de déléguer. Entity-scopé comme les install notes —
  // sans entityId, pas d'isolation, donc pas de liste.
  const codeProjects = entityId ? await listCodeProjectsForContext(db, entityId) : [];

  // What Nodal's sandbox measured on this machine (#1243). The status is
  // probed once per process, started when the runner boots (server.ts), and
  // kept: here it is almost always already settled. A turn that comes while
  // the probe still runs waits for it, as its first command would (a few
  // seconds at most, the probe's duration).
  const status = await sandbox.status();
  const sandboxLimits =
    status.state === 'available' ? (status.limits ?? []).map(sandboxLimitCode) : [];

  return {
    os: detectOs(),
    ...(version !== undefined ? { version } : {}),
    networkMode,
    authMode,
    ...(lanAddresses !== undefined ? { lanAddresses } : {}),
    ...(containerized ? { containerized } : {}),
    ...(installNotes ? { installNotes } : {}),
    ...(codeProjects.length > 0 ? { codeProjects } : {}),
    ...(sandboxLimits.length > 0 ? { sandboxLimits } : {}),
    timezone,
    localTime,
  };
}
