// routes/agent.ts — POST /api/agent — create a pending job, optionally trigger
// 1:1 with legacy api/agent.py async mode
//
// POST /api/agent { agentSlug, task, entityId?, channel?, chatId?, parentJobId? } → { jobId }

import type { Context } from 'hono';
import { z } from 'zod';
import { isAbsolute, resolve } from 'node:path';
import { projectKey } from '@nodal-agents/shared';
import { ownServerUrl } from '@nodal-agents/shared/own-server';
import { realPathOf } from '@nodal-agents/shared/real-path';
import { isExistingDirectory } from '@nodal-agents/tools';
import { eq, and, designateChat } from '@nodal-agents/db';
import { resolveTransportChannel } from '@nodal-agents/delivery';
import { agentJobs, agents } from '@nodal-agents/db';
import type { RunnerDeps } from '../deps.ts';
import type { RunnerEnv } from '../env.ts';

// ─── Request schema ───────────────────────────────────────────────────────────

export const AgentRequestSchema = z.object({
  task: z.string().min(1).max(200_000), // generous: large pasted tasks / skill content
  agentSlug: z.string().optional(),
  /**
   * The workspace the request is for, same contract as `/api/chat`. Without
   * it, a trusted caller got its session's workspace — and on the runner the
   * session is the local-trust one, always the local workspace — so a slug of
   * any other workspace could not be reached. An untrusted caller may only
   * name its own.
   */
  entityId: z.string().guid().optional(),
  // Not `device` (#945): a device's request is a turn of ITS conversation
  // (`POST /api/devices/:deviceId/conversation`, then the chat or voice
  // route), which records the device. A bare `channel: 'device'` here would
  // claim a device origin with no device behind it.
  channel: z
    .enum(['telegram', 'api', 'whatsapp', 'internal', 'cron', 'task-board', 'slack', 'discord'])
    .default('api'),
  chatId: z.string().optional().nullable(),
  parentJobId: z.string().guid().optional().nullable(),
  /**
   * A working folder attached to THIS request (#507): an absolute path to an
   * existing directory. It goes on the job row and down the delegation tree
   * of the run, never onto an agent.
   */
  jobFolder: z.string().min(1).max(1024).optional().nullable(),
  triggerImmediately: z.boolean().default(true),
});

export type AgentRequest = z.infer<typeof AgentRequestSchema>;

/**
 * Deux chemins désignent-ils le MÊME dossier ? L'identité réelle (revue Codex
 * de #507, passe 4) : le chemin résolu sur le disque (une jonction ou un lien
 * mène à sa cible), puis la clé de chemin de la plateforme (`projectKey` :
 * insensible à la casse et au séparateur sous Windows, telle quelle ailleurs).
 * Un chemin qui n'existe plus a la forme réelle de son ancêtre existant
 * (`@nodal-agents/shared/real-path`) : deux écritures du même dossier restent
 * le même dossier une fois celui-ci supprimé.
 */
function memeDossier(a: string, b: string): boolean {
  const reel = (p: string): string => realPathOf(resolve(p));
  return projectKey(reel(a)) === projectKey(reel(b));
}

// ─── agentRoute ───────────────────────────────────────────────────────────────

export async function agentRoute(
  c: Context,
  deps: RunnerDeps,
  runnerEnv: RunnerEnv,
): Promise<Response> {
  // Parse + validate body
  const body = await c.req.json().catch(() => null);
  const parsed = AgentRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
  }

  const { task, agentSlug, channel, chatId, parentJobId, jobFolder, triggerImmediately } =
    parsed.data;
  const requestedEntityId = parsed.data.entityId;

  // Refused, never guessed: a relative path would resolve against whatever the
  // runner's cwd happens to be, and a missing one would fail deep in a
  // delegate, long after the owner sent the request (invariant #4).
  // Un code et des champs typés, jamais une phrase du runner (invariant #2).
  if (jobFolder && (!isAbsolute(jobFolder) || !isExistingDirectory(jobFolder))) {
    return c.json(
      {
        error: 'job_folder_invalid',
        jobFolder,
        reason: isAbsolute(jobFolder) ? 'not_a_directory' : 'not_absolute',
      },
      400,
    );
  }

  // Resolve agentSlug → agentId (entity-scoped via caller — finding #4/#5).
  // A trusted caller (web via WORKER_SECRET) may or may not
  // forward a session cookie — no cookie means a global caller (cron/
  // internal/Telegram dispatch has no entity to scope to), so it keeps the
  // pre-existing session-or-null fallback. An UNTRUSTED session bearer-token
  // caller is never allowed to fall through to that global (entityId=null,
  // cross-entity) slug resolution below — its entity is always its own
  // session's, taken from the auth context the admission already
  // verified (never null, since that path requires a session to pass).
  //
  // P2a (F-6, audit #2 — resolved): agents.slug moved from a global unique
  // constraint to unique per (entity_id, slug). The entityId===null branch
  // below (trusted caller, no session — cron/internal/Telegram dispatch) does
  // a genuinely global slug scan; if two entities legitimately share a slug,
  // resolving an arbitrary row would be a silent correctness bug (violates
  // invariant #4 — no silent smart fallbacks). Decision: fail loud instead —
  // see the `ambiguous_agent_slug` check below. The nominal case (a single
  // agent holds that slug install-wide) is unchanged.
  const callerTrusted = c.get('callerTrusted');
  let entityId: string | null;
  if (!callerTrusted && requestedEntityId && requestedEntityId !== c.get('callerEntityId')) {
    return c.json({ error: 'forbidden' }, 403);
  }
  if (requestedEntityId) {
    entityId = requestedEntityId;
  } else if (callerTrusted) {
    const session = await deps.authProvider.getSession(c.req.raw);
    entityId = session?.entityId ?? null;
  } else {
    entityId = c.get('callerEntityId') ?? null;
  }

  let agentId: string | null = null;

  if (agentSlug) {
    const conditions = [eq(agents.slug, agentSlug), eq(agents.active, true)];
    if (entityId) {
      conditions.push(eq(agents.entityId, entityId));
    }

    // Fetch up to 2 rows (not just 1) when entityId is null: the only way to
    // tell a genuinely global scan apart from the normal single-match case
    // without a second query. Entity-scoped lookups can never be ambiguous
    // (entityId + slug is unique by constraint), so 1 is enough there.
    const agentRows = await deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(...conditions))
      .limit(entityId ? 1 : 2);

    if (agentRows.length === 0) {
      return c.json({ error: 'agent_not_found', agentSlug }, 400);
    }
    if (!entityId && agentRows.length > 1) {
      return c.json(
        {
          error: 'ambiguous_agent_slug',
          agentSlug,
          message:
            `Multiple agents across different workspaces share the slug "${agentSlug}" and no ` +
            'entity/session was provided to disambiguate. Pass an explicit entityId, or route ' +
            'this request through an authenticated session.',
        },
        400,
      );
    }
    agentId = agentRows[0]?.id ?? null;
  } else {
    // Default: find the entity's default agent. Without an entity, the
    // default agent of the install — and several workspaces each have one:
    // fail loud, like an ambiguous slug, rather than take whichever row comes
    // first (invariant #4).
    const defaultAgentRows = await deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(
        entityId
          ? and(eq(agents.entityId, entityId), eq(agents.isDefault, true), eq(agents.active, true))
          : and(eq(agents.isDefault, true), eq(agents.active, true)),
      )
      .limit(2);
    if (!entityId && defaultAgentRows.length > 1) {
      return c.json({ error: 'ambiguous_default_agent' }, 400);
    }
    agentId = defaultAgentRows[0]?.id ?? null;
  }

  // F-2 (audit #2): a caller-supplied parentJobId must belong to THIS
  // request's own entity before we attach a new job as its child. Without
  // this check, a bearer-token caller for entity B could pass a parentJobId
  // from entity A's job that is sitting in `awaiting_delegation`, then let
  // this new job complete to have its result injected into entity A's job
  // via maybeResumeParent (execute.ts) — a cross-entity result injection.
  // Jobs page grouping (migration 0059): a job created with a parentJobId
  // inherits that parent's conversation_id (same thread); otherwise this is
  // a standalone API/cron dispatch and stays null.
  let conversationId: string | null = null;
  // Le dossier du job : celui de la demande pour un job racine, celui du
  // PARENT pour un enfant — toujours, comme la délégation (router/delegate.ts)
  // et le tableau de tâches (cron/execute-ready.ts). Un enfant ne peut ni en
  // changer ni en recevoir un que son parent n'a pas : ce serait élargir le
  // dossier que la personne a accordé (revue Codex de #507, P1).
  let dossierDuJob: string | null = jobFolder ?? null;
  if (parentJobId) {
    const [parentJob] = await deps.db
      .select({
        entityId: agentJobs.entityId,
        conversationId: agentJobs.conversationId,
        jobFolder: agentJobs.jobFolder,
      })
      .from(agentJobs)
      .where(eq(agentJobs.id, parentJobId))
      .limit(1);
    if (!parentJob) {
      return c.json({ error: 'parent_job_not_found' }, 400);
    }
    // entityId is null only for a trusted system/internal caller with no user
    // session attached (cron / WORKER_SECRET without a forwarded cookie) —
    // that caller already holds WORKER_SECRET, a pre-existing trust boundary
    // stronger than anything checkable per-request here.
    if (entityId && parentJob.entityId !== entityId) {
      return c.json({ error: 'parent_job_entity_mismatch' }, 403);
    }
    conversationId = parentJob.conversationId;
    const dossierDuParent = parentJob.jobFolder ?? null;
    if (jobFolder && (dossierDuParent === null || !memeDossier(jobFolder, dossierDuParent))) {
      return c.json(
        {
          error: 'job_folder_differs_from_parent',
          jobFolder,
          parentJobFolder: dossierDuParent,
        },
        400,
      );
    }
    dossierDuJob = dossierDuParent;
  }

  // Create the job row
  const [job] = await deps.db
    .insert(agentJobs)
    .values({
      entityId: entityId ?? undefined,
      agentId: agentId ?? undefined,
      channel,
      task,
      // The chat of a request that came FROM a transport carries that
      // transport; an id sent with any other channel has no known platform
      // and carries none (#649) — never guessed.
      // (A channel is a transport when resolveTransportChannel keeps it as is.)
      ...designateChat(chatId, resolveTransportChannel(channel) === channel ? channel : null),
      parentJobId: parentJobId ?? undefined,
      conversationId: conversationId ?? undefined,
      jobFolder: dossierDuJob ?? undefined,
      status: 'pending',
      messages: [{ role: 'user', content: task }],
    })
    .returning({ id: agentJobs.id });

  if (!job) {
    return c.json({ error: 'job_creation_failed' }, 500);
  }

  // Trigger immediately (fire-and-forget to /api/worker)
  if (triggerImmediately) {
    void triggerWorker(job.id, runnerEnv);
  }

  return c.json({ jobId: job.id, status: 'pending' }, 202);
}

// ─── triggerWorker helper ─────────────────────────────────────────────────────

/**
 * Fire-and-forget POST to /api/worker.
 * Exported so routes/telegram.ts and other callers can reuse it.
 *
 * The runner calls ITSELF, with the install's secret: on the address it
 * listens on (`BIND`, `PORT`), never on a name (`@nodal-agents/shared/own-server`).
 * `APP_URL` is the public address other uses accept requests under; a name
 * there could resolve to something that is not this runner.
 */
export async function triggerWorker(jobId: string, runnerEnv: RunnerEnv): Promise<void> {
  const url = `${ownServerUrl(runnerEnv.BIND, runnerEnv.PORT)}/api/worker`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (runnerEnv.WORKER_SECRET) {
    headers['Authorization'] = `Bearer ${runnerEnv.WORKER_SECRET}`;
  }

  void fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jobId }),
    // A stalled localhost socket must not leave this fire-and-forget promise
    // pending forever — bounded so it always settles (and its .catch below
    // always runs) even if /api/worker never responds. Semantics unchanged:
    // still fire-and-forget; a timed-out trigger is recovered the same way a
    // failed one already is (cron orphan detection).
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    // Ignored — orphan detection in cron will recover stuck jobs
  });
}
