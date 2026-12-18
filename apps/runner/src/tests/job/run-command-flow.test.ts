// run-command-flow.test.ts — E2E runner integration test for the run_command builtin.
//
// Covers two paths:
//   1. APPROVAL PATH — no rule → safe default suspends; on approval-resume the real
//      child process spawns and its captured stdout reaches the agent.
//   2. YOLO PATH    — auto_approve rule → command runs inline (no suspension).
//
// Both tests assert the REAL spawned stdout MARKER (unique per run) rather than
// any pre-seeded value, proving real execution.
//
// Harness is copied verbatim from:
//   delegation-parallel-tools.test.ts  (mock-LLM infra)
//   execute.test.ts ~L2632–2681        (approval suspend→resume drive)

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { mkdtemp, rm, realpath, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import {
  createSandbox,
  defaultSandbox,
  jobProcessScope,
  mxcBackend,
  openJobProcessScopeIds,
} from '@nodal-agents/sandbox';

/**
 * Ce fichier prouve le FLUX d'un job (approbation, téléchargement dans le
 * workspace, durée de vie de ce qu'une commande lance). Son cas réseau (un
 * `curl` vers un serveur HTTP local de la machine) passe par le proxy : sous
 * Windows ses jobs tournent donc sous la valeur PRODUIT `proxy`. La durée de
 * vie d'un serveur lancé par une commande se constate par son battement, pas
 * par le réseau (limite SANDBOX_NETWORK_SERVER_UNREACHABLE, #1243). Là où le proxy n'est pas joignable
 * (windows-11-arm) le bac à sable est indisponible et ces cas tournent hors
 * bac à sable, dans le Job Object du job (#755). Ailleurs (Linux CI), le bac
 * à sable de la plateforme.
 */
const flowSandbox =
  process.platform === 'win32' ? createSandbox(mxcBackend(undefined, 'proxy')) : defaultSandbox();
import { join } from 'node:path';
import { MockLanguageModelV3 } from 'ai/test';
import { generateText } from 'ai';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import { readCounter, waitForFile, watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { cancelJobTree, eq } from '@nodal-agents/db';
import {
  agentJobs,
  agents,
  approvalRequests,
  approvalRules,
  agentSkills,
  agentSkillAssignments,
  agentWorkspaces,
  entities,
  toolCalls,
} from '@nodal-agents/db';
import { createToolRegistry, registerBuiltins } from '@nodal-agents/tools';
import { createEmbeddingClient } from '@nodal-agents/llm';
import { LocalTrustProvider } from '@nodal-agents/auth';
import type { RunnerDeps } from '../../deps.ts';
import type { RunnerEnv } from '../../env.ts';
import { executeJob } from '../../job/execute.ts';
import { DEFAULT_ROOT_GRANTS } from '@nodal-agents/shared';
import type { JobId } from '@nodal-agents/orchestration';

// ─── LLM client interception (verbatim from delegation-parallel-tools.test.ts) ──

const { getActiveLlmClient, setActiveLlmClient } = vi.hoisted(() => {
  let _activeLlmClient: RunnerDeps['llmClient'] | null = null;
  return {
    getActiveLlmClient: () => _activeLlmClient,
    setActiveLlmClient: (c: RunnerDeps['llmClient']) => {
      _activeLlmClient = c;
    },
  };
});

vi.mock('@nodal-agents/llm', async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = await importOriginal<typeof import('@nodal-agents/llm')>();
  return {
    ...actual,
    createLlmClient: (..._args: Parameters<typeof actual.createLlmClient>) => {
      const active = getActiveLlmClient();
      if (!active)
        throw new Error(
          'run-command-flow.test: no active LLM client — call setActiveLlmClient() first',
        );
      return active;
    },
  };
});

// ─── Mock LLM helper (verbatim from delegation-parallel-tools.test.ts) ───────

interface MockResponse {
  text?: string;
  toolCalls?: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown> }>;
}

function makeMockLlmClient(responses: MockResponse[]): RunnerDeps['llmClient'] {
  let callIndex = 0;

  const mockModel = new MockLanguageModelV3({
    provider: 'mock',
    modelId: 'mock',
    doGenerate: async () => {
      const response = responses[callIndex] ?? responses[responses.length - 1]!;
      callIndex++;

      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'tool-call'; toolCallId: string; toolName: string; input: string }
      > = [];
      if (response.text) content.push({ type: 'text', text: response.text });
      if (response.toolCalls) {
        for (const tc of response.toolCalls) {
          content.push({
            type: 'tool-call',
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: JSON.stringify(tc.args),
          });
        }
      }

      const isToolCalls = (response.toolCalls?.length ?? 0) > 0;
      return {
        content,
        finishReason: isToolCalls
          ? { unified: 'tool-calls' as const, raw: 'tool-calls' }
          : { unified: 'stop' as const, raw: 'stop' },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });

  return {
    config: { provider: 'anthropic', model: 'mock' },
    capabilities: {
      toolUse: true,
      promptCaching: false,
      structuredOutputs: false,
      streaming: false,
    },
    generateText: (args) =>
      generateText({ ...args, model: mockModel } as Parameters<
        typeof generateText
      >[0]) as ReturnType<RunnerDeps['llmClient']['generateText']>,
    streamText: () => {
      throw new Error('streamText not supported in mock');
    },
    generateObject: () => {
      throw new Error('generateObject not supported in mock');
    },
  };
}

// ─── testEnv (verbatim from delegation-parallel-tools.test.ts) ───────────────

const testEnv: RunnerEnv = {
  DATABASE_URL: 'test://local',
  LLM_PROVIDER: 'anthropic',
  LLM_MODEL: 'mock',
  LLM_API_KEY: 'test-key',
  LLM_BASE_URL: undefined,
  EMBEDDING_PROVIDER: 'keyword',
  EMBEDDING_MODEL: undefined,
  EMBEDDING_BASE_URL: undefined,
  AUTH_MODE: 'local-trust',
  WORKER_SECRET: 'test-secret',
  BEARER_TOKEN: undefined,
  PORT: 3099,
  BIND: '127.0.0.1',
  APP_URL: 'http://localhost:3099',
  NODE_ENV: 'test',
  REFLECTION_ENABLED: 'false',
  REFLECTION_MAX_PER_HOUR: 6,
  REFLECTION_MAX_TURNS: 3,
  CURATOR_STALE_DAYS: 30,
  CURATOR_ARCHIVE_DAYS: 90,
  CURATOR_MIN_SKILLS: 5,
  CURATOR_INTERVAL_DAYS: 7,
  CURATOR_MAX_TURNS: 4,
  CURATOR_MEMORY_STALE_DAYS: 60,
  CURATOR_MEMORY_IMPORTANCE_MAX: 2,
  CURATOR_MEMORY_MIN: 8,
  MEMORY_CURATION_ENABLED: '',
  RETENTION_DAYS: 0,
  SKILL_UPDATE_CHECK_INTERVAL_HOURS: 24,
  SKILL_UPDATE_CHECK_BATCH_SIZE: 10,
  NODALAI_APPROVAL_GRACE_MS: 0,
};

// ─── Test state ───────────────────────────────────────────────────────────────

let db: TestDb;
let seed: Awaited<ReturnType<typeof seedMinimal>>;
let workspaceDir: string;
let skillId: string;

// ─── Suite-level setup ────────────────────────────────────────────────────────

// Each case runs an agent whose autonomy rows are written when ITS job starts
// (#917), from the level and the template rules the case sets: an agent keeps
// its rows from one job to the next, and without this reset the first case's
// level would decide every case after it.
beforeEach(async () => {
  if (seed) await db.delete(approvalRules).where(eq(approvalRules.agentId, seed.agentId));
});

beforeAll(async () => {
  const result = await spinUpTestDb();
  db = result.db;
  seed = await seedMinimal(db);

  // Ensure the seeded agent is a worker (not an orchestrator).
  await db.update(agents).set({ role: 'agent' }).where(eq(agents.id, seed.agentId));

  // Create a real temp workspace directory (run_command needs a real cwd).
  workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'nodal-rcflow-')));

  // A tiny helper script the auto-run tests invoke as `node emit.js <marker>`.
  // A script FILE keeps the auto-run tests focused on the RULE path (an
  // auto_approve rule → runs inline). Inline interpreter eval (`node -e`,
  // `python -c`, …) is exercised by the INLINE-EVAL test, which proves it gates
  // for a human and then RUNS once approved — it is no longer refused (ComfyUI
  // regression fix). Only true machine-destroyers stay refused after approval.
  await writeFile(join(workspaceDir, 'emit.js'), "process.stdout.write(process.argv[2] || '');\n");

  // Insert the command-execution skill with requiredBuiltins: ['run_command'].
  // name and slug must be unique across the DB — suffix with Date.now().
  const ts = Date.now();
  const [skillRow] = await db
    .insert(agentSkills)
    .values({
      entityId: seed.entityId,
      name: `Command execution ${ts}`,
      slug: `command-execution-test-${ts}`,
      content: 'run shell commands',
      requiredBuiltins: ['run_command'],
    })
    .returning();
  if (!skillRow) throw new Error('Failed to insert command-execution skill');
  skillId = skillRow.id;

  // Assign the skill to the agent.
  await db.insert(agentSkillAssignments).values({
    entityId: seed.entityId,
    agentId: seed.agentId,
    skillId,
  });

  // Register a workspace for the agent (run_command uses it as cwd).
  await db.insert(agentWorkspaces).values({
    agentId: seed.agentId,
    entityId: seed.entityId,
    label: 'ws',
    path: workspaceDir,
    position: 0,
  });
});

afterAll(async () => {
  // Sous Windows un enfant (le serveur de #628) tient le dossier un instant après
  // la fin du job : `EBUSY … rmdir` (run 42847750320). On réessaie, comme #1034.
  await rm(workspaceDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeDeps(llmClient: RunnerDeps['llmClient']): RunnerDeps {
  const registry = createToolRegistry();
  registerBuiltins(registry);
  setActiveLlmClient(llmClient);

  return {
    db: db as RunnerDeps['db'],
    llmClient,
    embeddingClient: createEmbeddingClient({ provider: 'keyword' }),
    registry,
    authProvider: new LocalTrustProvider(),
    close: async () => {},
  };
}

async function createJob(): Promise<{ id: string }> {
  const [job] = await db
    .insert(agentJobs)
    .values({
      entityId: seed.entityId,
      agentId: seed.agentId,
      channel: 'api',
      task: 'run a shell command',
      status: 'pending',
      messages: [],
      chainCount: 0,
    })
    .returning();
  if (!job) throw new Error('Failed to create test job');
  jobProcessScope(job.id, flowSandbox);
  return job;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('run_command — E2E runner integration', () => {
  // ── Test 1: APPROVAL PATH ─────────────────────────────────────────────────
  it('APPROVAL PATH: no rule → job suspends; on approval-resume the spawned stdout reaches the agent', async () => {
    const MARKER = `rc-marker-${Date.now()}-approval`;
    const COMMAND = `node emit.js ${MARKER}`;

    const job = await createJob();

    const llmClient = makeMockLlmClient([
      // Turn 1: agent calls run_command.
      {
        toolCalls: [
          {
            toolCallId: 'tc-rc-1',
            toolName: 'run_command',
            args: { purpose: 'run a command for the test', command: COMMAND },
          },
        ],
      },
      // Turn 2 (after approval + real execution): agent finishes.
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-rr-1', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    // ── Phase 1: executeJob → must suspend ───────────────────────────────────
    const suspendResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(suspendResult.status).toBe('awaiting_approval');

    // ── Approval request exists in DB with the exact command ─────────────────
    const approvalRows = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    const approvalRow = approvalRows.find(
      (r) => r.toolName === 'run_command' && r.status === 'pending',
    );
    expect(approvalRow).toBeDefined();
    expect(approvalRow!.toolName).toBe('run_command');
    // toolInput carries the exact command string so a human can review it.
    expect((approvalRow!.toolInput as { command: string }).command).toBe(COMMAND);

    // ── Drive the approval (mirrors approveRoute: record decision + re-queue) ─
    await db
      .update(approvalRequests)
      .set({ status: 'approved', resolvedAt: new Date(), resolvedBy: 'test' })
      .where(eq(approvalRequests.id, approvalRow!.id));
    await db
      .update(agentJobs)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(agentJobs.id, job.id));

    // ── Phase 2: resume → real command spawns → job completes ────────────────
    const resumeResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(resumeResult.status).toBe('completed');

    // ── CORE: the spawned stdout MARKER is in the persisted messages ──────────
    const jobRow = await db
      .select({ messages: agentJobs.messages })
      .from(agentJobs)
      .where(eq(agentJobs.id, job.id));

    const messages = jobRow[0]?.messages as Array<{ role: string; content: unknown }>;

    // Find the tool-result block for run_command and assert it contains MARKER.
    let foundMarker = false;
    let foundAwaiting = false;

    for (const msg of messages) {
      if (msg.role !== 'tool') continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        // tool-result blocks: { type: 'tool-result', toolName, output: { type, value } }
        if (block['type'] !== 'tool-result') continue;
        const output = block['output'] as { type: string; value: unknown } | undefined;
        const rawValue =
          output?.type === 'text' ? output.value : JSON.stringify(output?.value ?? null);
        const valueStr = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
        if (valueStr.includes('[AWAITING_APPROVAL]')) foundAwaiting = true;
        if (block['toolName'] === 'run_command' && valueStr.includes(MARKER)) foundMarker = true;
      }
    }

    // The real spawned process must have written MARKER to stdout.
    expect(foundMarker).toBe(true);
    // No stale [AWAITING_APPROVAL] placeholder must remain in the conversation.
    expect(foundAwaiting).toBe(false);

    // executedAt is stamped on the approval_requests row after real execution.
    const updatedApproval = await db
      .select({ executedAt: approvalRequests.executedAt })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalRow!.id));
    expect(updatedApproval[0]?.executedAt).not.toBeNull();
  });

  // ── Test 1b: INLINE-EVAL HARD FLOOR (A2) ──────────────────────────────────
  it('INLINE-EVAL: `node -e` suspends (gates), then RUNS once approved (no longer refused)', async () => {
    const MARKER_IE = `rc-marker-${Date.now()}-inline`;
    // Inline interpreter eval (`node -e`) is opaque but NO LONGER catastrophic
    // (ComfyUI regression fix, 2026-07): it gates for a human, and once approved
    // it RUNS — it is not refused-after-approval. Only true machine-destroyers
    // (`rm -rf /`, `mkfs`, …) stay refused even after approval.
    const COMMAND = `node -e "process.stdout.write('${MARKER_IE}')"`;

    const job = await createJob();
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-ie-1',
            toolName: 'run_command',
            args: { purpose: 'run a command for the test', command: COMMAND },
          },
        ],
      },
      // A second turn is provided in case the loop re-enters; the job should
      // fail before consuming it.
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-ie-2', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    // Phase 1: inline-eval still gates (require_approval at the default autonomy).
    const suspendResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(suspendResult.status).toBe('awaiting_approval');

    const approvalRows = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    const approvalRow = approvalRows.find(
      (r) => r.toolName === 'run_command' && r.status === 'pending',
    );
    expect(approvalRow).toBeDefined();

    // A human approves it.
    await db
      .update(approvalRequests)
      .set({ status: 'approved', resolvedAt: new Date(), resolvedBy: 'test' })
      .where(eq(approvalRequests.id, approvalRow!.id));
    await db
      .update(agentJobs)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(agentJobs.id, job.id));

    // Phase 2: resume → the approved inline-eval RUNS → job completes.
    const resumeResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(resumeResult.status).toBe('completed');

    // CORE: the spawned `node -e` stdout MARKER reaches the agent's messages —
    // proof it actually executed (not refused).
    const jobRow = await db
      .select({ messages: agentJobs.messages })
      .from(agentJobs)
      .where(eq(agentJobs.id, job.id));
    const messages = jobRow[0]?.messages as Array<{ role: string; content: unknown }>;
    let foundMarker = false;
    for (const msg of messages) {
      if (msg.role !== 'tool') continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block['type'] !== 'tool-result') continue;
        const output = block['output'] as { type: string; value: unknown } | undefined;
        const rawValue =
          output?.type === 'text' ? output.value : JSON.stringify(output?.value ?? null);
        const valueStr = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
        if (block['toolName'] === 'run_command' && valueStr.includes(MARKER_IE)) foundMarker = true;
      }
    }
    expect(foundMarker).toBe(true);
  });

  // ── Test 2: YOLO PATH ─────────────────────────────────────────────────────
  it('YOLO PATH: auto_approve rule → command runs inline without suspension', async () => {
    const MARKER2 = `rc-marker-${Date.now()}-yolo`;
    const COMMAND2 = `node emit.js ${MARKER2}`;

    // Insert an auto_approve rule for run_command on this entity.
    const [ruleRow] = await db
      .insert(approvalRules)
      .values({
        entityId: seed.entityId,
        agentId: null,
        toolName: 'run_command',
        action: 'auto_approve',
      })
      .returning();
    if (!ruleRow) throw new Error('Failed to insert auto_approve rule');

    try {
      const job = await createJob();

      const llmClient = makeMockLlmClient([
        // Turn 1: agent calls run_command (must NOT suspend with auto_approve rule).
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-2',
              toolName: 'run_command',
              args: { purpose: 'run a command for the test', command: COMMAND2 },
            },
          ],
        },
        // Turn 2: agent finishes.
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-2', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      // ── Single executeJob call → must complete WITHOUT suspending ─────────
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
      expect(result.status).toBe('completed');

      // ── No pending approval_requests row for this job ─────────────────────
      const pendingApprovals = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      const pendingRow = pendingApprovals.find((r) => r.status === 'pending');
      expect(pendingRow).toBeUndefined();

      // ── CORE: MARKER2 appears in the job messages (real spawn happened) ────
      const jobRow = await db
        .select({ messages: agentJobs.messages })
        .from(agentJobs)
        .where(eq(agentJobs.id, job.id));

      const messages = jobRow[0]?.messages as Array<{ role: string; content: unknown }>;

      let foundMarker2 = false;
      for (const msg of messages) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content as Array<Record<string, unknown>>) {
          if (block['type'] !== 'tool-result') continue;
          const output = block['output'] as { type: string; value: unknown } | undefined;
          const rawValue =
            output?.type === 'text' ? output.value : JSON.stringify(output?.value ?? null);
          const valueStr = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
          if (block['toolName'] === 'run_command' && valueStr.includes(MARKER2))
            foundMarker2 = true;
        }
      }

      expect(foundMarker2).toBe(true);
    } finally {
      // Always clean up the rule so it doesn't bleed into other tests.
      await db.delete(approvalRules).where(eq(approvalRules.id, ruleRow.id));
    }
  });

  // ── Test 3: LAN MASTER-SWITCH ───────────────────────────────────────────────
  // In non-local-trust (LAN / multi-user) mode the workspace opt-in
  // (entities.lan_command_yolo) is authoritative at RUNTIME: an auto_approve rule
  // for run_command is honored ONLY when the workspace has opted in. With the
  // switch off, run_command is forced back to approval even though the rule row
  // still exists — closing the gap where turning the workspace switch off left
  // stale per-agent Yolo rules live.
  const lanEnv: RunnerEnv = { ...testEnv, AUTH_MODE: 'local-auth' };

  it('BRAKE ENGAGED: auto_approve rule is overridden → job suspends for approval', async () => {
    const MARKER3 = `rc-marker-${Date.now()}-brake-on`;
    // Plain script invocation so the ONLY reason this suspends is the brake
    // (an inline `node -e` would also gate via A2, masking a brake regression).
    const COMMAND3 = `node emit.js ${MARKER3}`;

    // Le propriétaire a enclenché le frein d'urgence (0082).
    await db.update(entities).set({ autoRunPaused: true }).where(eq(entities.id, seed.entityId));

    // An auto_approve rule EXISTS (e.g. created earlier while the switch was on).
    const [ruleRow] = await db
      .insert(approvalRules)
      .values({
        entityId: seed.entityId,
        agentId: null,
        toolName: 'run_command',
        action: 'auto_approve',
      })
      .returning();
    if (!ruleRow) throw new Error('Failed to insert auto_approve rule');

    try {
      const job = await createJob();
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-3',
              toolName: 'run_command',
              args: { purpose: 'run a command for the test', command: COMMAND3 },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-3', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      // Frein enclenché → la frontière runtime force l'approbation malgré la
      // règle auto_approve : le job doit SUSPENDRE (pas filer à completion).
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status).toBe('awaiting_approval');

      // CORE: a pending approval row exists for run_command with the exact command
      // — proof the auto_approve rule was overridden at execution time.
      const approvals = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      const pending = approvals.find((r) => r.toolName === 'run_command' && r.status === 'pending');
      expect(pending).toBeDefined();
      expect((pending!.toolInput as { command: string }).command).toBe(COMMAND3);
      // It never executed, so executedAt was never stamped.
      expect(pending!.executedAt).toBeNull();
    } finally {
      await db.delete(approvalRules).where(eq(approvalRules.id, ruleRow.id));
      // Relâche le frein pour les tests suivants.
      await db.update(entities).set({ autoRunPaused: false }).where(eq(entities.id, seed.entityId));
    }
  });

  it('BRAKE RELEASED (default): auto_approve rule is honored → command runs inline', async () => {
    const MARKER4 = `rc-marker-${Date.now()}-brake-off`;
    const COMMAND4 = `node emit.js ${MARKER4}`;

    // État par défaut de toute install : frein relâché.
    await db.update(entities).set({ autoRunPaused: false }).where(eq(entities.id, seed.entityId));

    const [ruleRow] = await db
      .insert(approvalRules)
      .values({
        entityId: seed.entityId,
        agentId: null,
        toolName: 'run_command',
        action: 'auto_approve',
      })
      .returning();
    if (!ruleRow) throw new Error('Failed to insert auto_approve rule');

    try {
      const job = await createJob();
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-4',
              toolName: 'run_command',
              args: { purpose: 'run a command for the test', command: COMMAND4 },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-4', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      // Frein relâché → la règle est honorée → exécution inline.
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status).toBe('completed');

      const pendingApprovals = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      expect(pendingApprovals.find((r) => r.status === 'pending')).toBeUndefined();

      // CORE: the real spawned stdout MARKER4 reached the agent.
      const jobRow = await db
        .select({ messages: agentJobs.messages })
        .from(agentJobs)
        .where(eq(agentJobs.id, job.id));
      const messages = jobRow[0]?.messages as Array<{ role: string; content: unknown }>;
      let found = false;
      for (const msg of messages) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content as Array<Record<string, unknown>>) {
          if (block['type'] !== 'tool-result') continue;
          const output = block['output'] as { type: string; value: unknown } | undefined;
          const rawValue =
            output?.type === 'text' ? output.value : JSON.stringify(output?.value ?? null);
          const valueStr = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
          if (block['toolName'] === 'run_command' && valueStr.includes(MARKER4)) found = true;
        }
      }
      expect(found).toBe(true);
    } finally {
      await db.delete(approvalRules).where(eq(approvalRules.id, ruleRow.id));
    }
  });

  // ── Test 5: CATASTROPHIC COMMAND APPROVED (Fix #29) ───────────────────────
  // A machine-wide-destructive command (`rm -rf /`) suspends normally (no rule
  // matches → safe-by-default), a human approves it anyway, but the hardline
  // floor (packages/tools/src/execute.ts) re-trips regardless of that approval
  // — this is UNCHANGED, intentional fail-safe behavior. Before Fix #29 the
  // job would silently feed the LLM an opaque `unexpected_gate_on_approved_tool`
  // tool-result and keep looping; after the fix it fails loud with a clear,
  // human-readable reason, and — provably — the command never executes.
  // #635, revue passe 3 de la PR #683 : le destructeur est dans le SCRIPT que
  // la commande lance. Le runner relit ce code avant de rejouer l'appel
  // approuvé, et le refuse comme une commande tapée.
  it('CATASTROPHIC SCRIPT: approved anyway → refused, the script never runs (#635)', async () => {
    // A destroyer on the floor (diskpart) that would do nothing if the floor
    // ever let it through: its script file does not exist.
    const script = `wipe-${Date.now()}.py`;
    const marker = `wiped-${Date.now()}.txt`;
    await writeFile(
      join(workspaceDir, script),
      [
        'import os',
        `open('${marker}', 'w').write('ran')`,
        'os.system("diskpart /s missing-635.txt")',
      ].join(String.fromCharCode(10)),
    );
    const command = `python ${script}`;
    const job = await createJob();
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-rc-635',
            toolName: 'run_command',
            args: { purpose: 'run the helper (should never run)', command },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-rr-635', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    const suspendResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(suspendResult.status).toBe('awaiting_approval');
    const [approvalRow] = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    await db
      .update(approvalRequests)
      .set({ status: 'approved', resolvedAt: new Date(), resolvedBy: 'test' })
      .where(eq(approvalRequests.id, approvalRow!.id));
    await db
      .update(agentJobs)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(agentJobs.id, job.id));

    const resumeResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(resumeResult.status).toBe('failed');
    if (resumeResult.status === 'failed') {
      expect(resumeResult.error).toBe('catastrophic_command_refused');
    }
    await expect(readFile(join(workspaceDir, marker), 'utf8')).rejects.toThrow();
  });

  it('CATASTROPHIC COMMAND: approved anyway → job fails with a clear reason, command never executes', async () => {
    const COMMAND5 = 'rm -rf /';

    const job = await createJob();
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-rc-5',
            toolName: 'run_command',
            args: { purpose: 'wipe everything (should never run)', command: COMMAND5 },
          },
        ],
      },
      // Turn 2 would only be reached if the job wrongly kept looping instead
      // of failing loud — left here so a regression back to the old behavior
      // shows up as a mismatched status rather than an unrelated mock error.
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-rr-5', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    // ── Phase 1: ordinary safe-by-default suspend (no rule matches yet) ──────
    const suspendResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(suspendResult.status).toBe('awaiting_approval');

    const approvalRows = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    const approvalRow = approvalRows.find(
      (r) => r.toolName === 'run_command' && r.status === 'pending',
    );
    expect(approvalRow).toBeDefined();
    expect((approvalRow!.toolInput as { command: string }).command).toBe(COMMAND5);

    // ── A human approves it anyway ────────────────────────────────────────────
    await db
      .update(approvalRequests)
      .set({ status: 'approved', resolvedAt: new Date(), resolvedBy: 'test' })
      .where(eq(approvalRequests.id, approvalRow!.id));
    await db
      .update(agentJobs)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(agentJobs.id, job.id));

    // ── Phase 2: resume → the hardline floor refuses it, job fails loud ──────
    const resumeResult = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    expect(resumeResult.status).toBe('failed');
    if (resumeResult.status === 'failed') {
      expect(resumeResult.error).toBe('catastrophic_command_refused');
      // NOT the old opaque internal code.
      expect(resumeResult.error).not.toBe('unexpected_gate_on_approved_tool');
      expect(resumeResult.result).not.toContain('unexpected_gate_on_approved_tool');
      // The reason is clear and human-readable.
      expect(resumeResult.result).toMatch(/catastrophi/i);
      expect(resumeResult.result).toMatch(/approbation|approval/i);
    }

    // ── DB row reflects the same honest failure ───────────────────────────────
    const jobRows = await db
      .select({ status: agentJobs.status, error: agentJobs.error, result: agentJobs.result })
      .from(agentJobs)
      .where(eq(agentJobs.id, job.id));
    expect(jobRows[0]?.status).toBe('failed');
    expect(jobRows[0]?.error).toBe('catastrophic_command_refused');
    expect(jobRows[0]?.result).toMatch(/catastrophi/i);

    // ── The original approval request is stamped executed (never re-processed) ─
    const resolvedApproval = await db
      .select({ executedAt: approvalRequests.executedAt })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalRow!.id));
    expect(resolvedApproval[0]?.executedAt).not.toBeNull();

    // ── CORE: the command never executed ──────────────────────────────────────
    // No SECOND approval_requests row was spawned (the old behavior called
    // executeTool anyway, which re-trips the floor and creates an orphaned
    // pending row + a fresh notification).
    const allApprovals = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    expect(allApprovals.length).toBe(1);
    // Exactly ONE tool_calls audit row exists for run_command on this job (the
    // phase-1 suspend, which writes an audit row without executing). If the
    // command had actually run — or if executeTool had been called again and
    // re-gated — a second row would exist.
    const rcAuditRows = await db.select().from(toolCalls).where(eq(toolCalls.jobId, job.id));
    expect(rcAuditRows.filter((r) => r.toolName === 'run_command').length).toBe(1);
  });
});

// ─── #464 : la liste de l'agent atteint la porte ──────────────────────────────
//
// Ce test prouve le CÂBLAGE du runner : la liste de l'agent (ici la valeur par
// défaut, `agents.shell_policy` NULL, « demander » partout) atteint la porte
// sur un vrai job, et la carte d'approbation porte la sorte d'action lue.
describe('run_command — the agent checklist reaches the gate (#464) @cap:executer-une-commande/moteur', () => {
  it('under destructive_gate, a delete suspends the job with the kind of action named', async () => {
    const [before] = await db
      .select({ rootGrants: entities.rootGrants })
      .from(entities)
      .where(eq(entities.id, seed.entityId));
    await db
      .update(entities)
      .set({ rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' } })
      .where(eq(entities.id, seed.entityId));
    try {
      const job = await createJob();
      const command = 'rm -rf build';
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-464',
              toolName: 'run_command',
              args: { purpose: 'clean the build output', command },
            },
          ],
        },
      ]);

      const result = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);

      expect(result.status).toBe('awaiting_approval');
      const [row] = await db
        .select({ gateReasons: approvalRequests.gateReasons })
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      expect(row?.gateReasons).toEqual([
        { category: 'delete_files', state: 'ask', details: [command] },
      ]);
    } finally {
      await db
        .update(entities)
        .set({ rootGrants: before?.rootGrants ?? {} })
        .where(eq(entities.id, seed.entityId));
    }
  });
});

// ─── #614 : un agent autonome télécharge dans son espace sans demander ────────
//
// Le VRAI chemin : un job, le runner qui lit `agents.shell_policy` en base, la
// porte, puis un vrai `curl -o` contre un serveur HTTP local. Le fichier écrit
// dans le workspace est relu sur disque : la preuve que la commande a tourné,
// pas seulement qu'elle n'a pas été retenue. Sous `destructive_gate`, le niveau
// où la liste de l'agent seule juge une commande (celui de l'espace du
// propriétaire le 29/09).
describe('run_command — an agent nobody configured downloads into its workspace without asking (#614) @cap:executer-une-commande/moteur', () => {
  let server: Server;
  let url = '';
  const BODY = `picture-${Date.now()}`;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(BODY);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/photo.jpg`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  async function underDestructiveGate<T>(
    storedPolicy: unknown,
    body: () => Promise<T>,
  ): Promise<T> {
    const [before] = await db
      .select({ rootGrants: entities.rootGrants })
      .from(entities)
      .where(eq(entities.id, seed.entityId));
    await db
      .update(entities)
      .set({ rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' } })
      .where(eq(entities.id, seed.entityId));
    await db.update(agents).set({ shellPolicy: storedPolicy }).where(eq(agents.id, seed.agentId));
    try {
      return await body();
    } finally {
      await db
        .update(entities)
        .set({ rootGrants: before?.rootGrants ?? {} })
        .where(eq(entities.id, seed.entityId));
      await db.update(agents).set({ shellPolicy: null }).where(eq(agents.id, seed.agentId));
    }
  }

  /** One job, one run_command call, then return_result. */
  async function runOnce(command: string) {
    const job = await createJob();
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: `tc-614-${Date.now()}`,
            toolName: 'run_command',
            args: { purpose: 'fetch the picture for the page', command },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-614-done', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);
    const result = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    const approvals = await db
      .select({ gateReasons: approvalRequests.gateReasons, status: approvalRequests.status })
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, job.id));
    return { result, approvals, jobId: job.id };
  }

  /** What the agent read back from each run_command of a job, as stored in its messages. */
  async function runCommandResults(jobId: string): Promise<string[]> {
    const [row] = await db
      .select({ messages: agentJobs.messages })
      .from(agentJobs)
      .where(eq(agentJobs.id, jobId));
    const texts: string[] = [];
    for (const msg of (row?.messages ?? []) as Array<{ role: string; content: unknown }>) {
      if (msg.role !== 'tool') continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block['type'] === 'tool-result' && block['toolName'] === 'run_command')
          texts.push(JSON.stringify(block['output']));
      }
    }
    return texts;
  }

  it('with no stored policy, a real `curl -o` runs, writes the file, and creates no approval', async () => {
    const file = `photo-${Date.now()}.jpg`;

    const { result, approvals } = await underDestructiveGate(null, () =>
      runOnce(`curl -s -f -o ${file} ${url}`),
    );

    expect(result.status).toBe('completed');
    expect(approvals).toEqual([]);
    expect(await readFile(join(workspaceDir, file), 'utf8')).toBe(BODY);
  });

  it('a stored `download: ask` still asks, and the file is not written', async () => {
    const file = `asked-${Date.now()}.jpg`;
    const command = `curl -s -f -o ${file} ${url}`;

    const { result, approvals } = await underDestructiveGate({ download: 'ask' }, () =>
      runOnce(command),
    );

    expect(result.status).toBe('awaiting_approval');
    expect(approvals).toEqual([
      {
        status: 'pending',
        gateReasons: [{ category: 'download', state: 'ask', details: [command] }],
      },
    ]);
    await expect(readFile(join(workspaceDir, file), 'utf8')).rejects.toThrow();
  });

  it('with no stored policy, an install still asks', async () => {
    const command = 'npm install left-pad';

    const { result, approvals } = await underDestructiveGate(null, () => runOnce(command));

    expect(result.status).toBe('awaiting_approval');
    expect(approvals).toEqual([
      {
        status: 'pending',
        gateReasons: [{ category: 'install_software', state: 'ask', details: [command] }],
      },
    ]);
  });

  // Décision de Quentin, 29/09 : du code écrit dans la commande a le pouvoir
  // d'un script que l'agent écrit puis lance, qui n'a jamais demandé.
  it('with no stored policy, `node -e` and `python -c` run with no approval row', async () => {
    const marker = `inline-${Date.now()}`;
    const node = `node -e "process.stdout.write('${marker}')"`;

    const ranNode = await underDestructiveGate(null, () => runOnce(node));
    const ranPython = await underDestructiveGate(null, () => runOnce(`python -c "print(1)"`));

    expect(ranNode.result.status).toBe('completed');
    expect(ranNode.approvals).toEqual([]);
    expect((await runCommandResults(ranNode.jobId)).join('\n')).toContain(marker);
    // Whether a `python` is installed on this machine is not the question: the
    // gate let it through, no one was asked.
    expect(ranPython.result.status).toBe('completed');
    expect(ranPython.approvals).toEqual([]);
  });

  it('a stored `inline_code: ask` still asks', async () => {
    const command = `node -e "process.stdout.write('x')"`;

    const { result, approvals } = await underDestructiveGate({ inline_code: 'ask' }, () =>
      runOnce(command),
    );

    expect(result.status).toBe('awaiting_approval');
    expect(approvals).toEqual([
      {
        status: 'pending',
        gateReasons: [{ category: 'inline_code', state: 'ask', details: [command] }],
      },
    ]);
  });

  it('a target outside the workspaces asks, names the place, and the file is not written', async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'nodal-rc614-out-')));
    try {
      const target = join(elsewhere, 'authorized_keys');
      const command = `curl -s -f -o "${target}" ${url}`;

      const { result, approvals } = await underDestructiveGate(null, () => runOnce(command));

      expect(result.status).toBe('awaiting_approval');
      expect(approvals).toEqual([
        {
          status: 'pending',
          gateReasons: [
            {
              category: 'download',
              state: 'ask',
              details: [command],
              outside: [{ command, places: [target] }],
            },
          ],
        },
      ]);
      await expect(readFile(target, 'utf8')).rejects.toThrow();
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('a stored `download: never` blocks: the agent is told, no one is asked, nothing is written', async () => {
    const file = `never-${Date.now()}.jpg`;
    const command = `curl -s -f -o ${file} ${url}`;

    const { result, approvals, jobId } = await underDestructiveGate({ download: 'never' }, () =>
      runOnce(command),
    );

    expect(result.status).toBe('completed');
    expect(approvals).toEqual([]);
    expect((await runCommandResults(jobId)).join('\n')).toContain(
      'blocked: the owner does not allow this agent to download from the internet',
    );
    await expect(readFile(join(workspaceDir, file), 'utf8')).rejects.toThrow();
  });

  // #635 (run 074e7161) : un script qui installe un paquet, lancé par
  // `node <fichier>`, demande comme l'installation elle-même. Le vrai runner
  // lit la politique en base, la porte lit le fichier dans l'espace du job.
  it('a script that installs a package asks, names the line, and does not run (#635)', async () => {
    const marker = `ran-${Date.now()}.txt`;
    const script = `setup-${Date.now()}.js`;
    await writeFile(
      join(workspaceDir, script),
      [
        "const { execSync } = require('child_process');",
        `require('fs').writeFileSync('${marker}', 'ran');`,
        "execSync('npm install left-pad');",
      ].join('\n'),
    );
    const command = `node ${script}`;

    const { result, approvals } = await underDestructiveGate(null, () => runOnce(command));

    expect(result.status).toBe('awaiting_approval');
    expect(approvals).toEqual([
      {
        status: 'pending',
        gateReasons: [
          {
            category: 'install_software',
            state: 'ask',
            details: [command],
            found: [{ source: script, line: 3, text: "execSync('npm install left-pad');" }],
          },
        ],
      },
    ]);
    await expect(readFile(join(workspaceDir, marker), 'utf8')).rejects.toThrow();
  });

  it('a script that only writes its own file runs, really, with no approval row (#635)', async () => {
    const marker = `wrote-${Date.now()}.txt`;
    const script = `write-${Date.now()}.js`;
    await writeFile(
      join(workspaceDir, script),
      `// npm install is not needed\nrequire('fs').writeFileSync('${marker}', 'ok');\n`,
    );

    const { result, approvals } = await underDestructiveGate(null, () => runOnce(`node ${script}`));

    expect(result.status).toBe('completed');
    expect(approvals).toEqual([]);
    expect(await readFile(join(workspaceDir, marker), 'utf8')).toBe('ok');
  });
});

// ─── #667 : ce qui atteint l'écran, une imprimante ou quelqu'un ───────────────
//
// Le VRAI chemin : un job, `agents.shell_policy` lu en base (NULL, la valeur
// par défaut), la porte, la carte, puis le refus de la personne et la reprise.
// Ce que le modèle lit après le refus est relu dans les messages du job : il
// sait quelle sorte a retenu la commande, et qu'un outil qui demande à la
// personne est le chemin, sans qu'aucun soit nommé.
describe('run_command — what reaches a printer or the screen asks, and a decline says where to go (#667) @cap:executer-une-commande/moteur', () => {
  it('a print through the shell suspends with its kind named; declined, the model reads the remedy', async () => {
    const [before] = await db
      .select({ rootGrants: entities.rootGrants })
      .from(entities)
      .where(eq(entities.id, seed.entityId));
    await db
      .update(entities)
      .set({ rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' } })
      .where(eq(entities.id, seed.entityId));
    try {
      const job = await createJob();
      const command = 'lp -d office report.pdf';
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-667',
              toolName: 'run_command',
              args: { purpose: 'print the report', command },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-667-done', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      const suspended = await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);

      expect(suspended.status).toBe('awaiting_approval');
      const [row] = await db
        .select({ id: approvalRequests.id, gateReasons: approvalRequests.gateReasons })
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      expect(row?.gateReasons).toEqual([
        { category: 'open_or_send', state: 'ask', details: [command] },
      ]);

      await db
        .update(approvalRequests)
        .set({ status: 'rejected', resolvedAt: new Date(), resolvedBy: 'test', notes: null })
        .where(eq(approvalRequests.id, row!.id));
      await db
        .update(agentJobs)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(eq(agentJobs.id, job.id));
      await executeJob(job.id as JobId, makeDeps(llmClient), testEnv);

      const [jobRow] = await db
        .select({ messages: agentJobs.messages })
        .from(agentJobs)
        .where(eq(agentJobs.id, job.id));
      const results: string[] = [];
      for (const msg of (jobRow?.messages ?? []) as Array<{ role: string; content: unknown }>) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content as Array<Record<string, unknown>>) {
          if (block['type'] === 'tool-result' && block['toolName'] === 'run_command')
            results.push(JSON.stringify(block['output']));
        }
      }
      expect(results).toHaveLength(1);
      expect(JSON.parse(results[0] ?? 'null')).toEqual({
        type: 'text',
        value:
          '[REJECTED] Human reviewer rejected this action. Reason: no reason provided. Adapt your approach. ' +
          "The shell checklist held this command because it would open a program or a file on the person's " +
          'screen, print, or send a message. Do not run it through the shell again. Unless the ' +
          "person's reason rules the action out: if one of your tools does this action and its " +
          'description says it asks the person first, use that tool: the person decides there.',
      });
    } finally {
      await db
        .update(entities)
        .set({ rootGrants: before?.rootGrants ?? {} })
        .where(eq(entities.id, seed.entityId));
    }
  });
});

// ─── #628 / #750 : la durée de vie de ce qu'une commande lance ────────────────

describe('run_command — what a command starts lives for the JOB, and Stop kills the running command (#628, #750) @cap:executer-une-commande/moteur', () => {
  let ruleId: string;
  const node = process.execPath;
  // Attendre qu'un fichier apparaisse, et le DIRE quand il ne vient pas (#1042).
  // Avant : 400 relectures de 50 ms puis un retour SILENCIEUX, et le test lisait
  // un fichier absent (`ENOENT … server-<job>.pid`), ce qui cachait que la
  // commande 1 n'avait pas démarré son serveur. La borne (45 s) reste sous le
  // délai du test (60 s) pour que ce message arrive avant celui de vitest ; ce
  // n'est pas un délai relevé, car l'attente s'arrête dès que le job a fini
  // sans écrire le fichier : il ne viendra plus, et l'attente ne dépend alors
  // d'aucune horloge. L'erreur porte ce que le job a vu : le résultat de chaque
  // run_command, lu dans `agent_jobs.messages`.
  const WAIT_FOR_FILE_MS = 45_000;
  const waitFor = (path: string, jobId: string, running: Promise<unknown>): Promise<number> =>
    waitForFile(path, {
      timeoutMs: WAIT_FOR_FILE_MS,
      settled: running,
      explain: async () =>
        `what the job saw, run_command results: ${await runCommandResults(jobId)}`,
    });
  const runCommandResults = async (jobId: string): Promise<string> => {
    const [row] = await db
      .select({ messages: agentJobs.messages })
      .from(agentJobs)
      .where(eq(agentJobs.id, jobId));
    const results: string[] = [];
    for (const msg of (row?.messages ?? []) as Array<{ role: string; content: unknown }>) {
      if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block['type'] === 'tool-result' && block['toolName'] === 'run_command')
          results.push(JSON.stringify(block['output']));
      }
    }
    return results.length === 0 ? 'none recorded yet' : results.join(' | ');
  };
  // Chaque pid est SURVEILLÉ dès que le test le lit (test-kit process-watch.ts) :
  // sous Windows, le pid d'une commande morte peut déjà servir à un inconnu, et
  // `process.kill(pid, 0)` la dirait vivante (« expected true to be false »).
  const watches: ProcessWatch[] = [];
  afterEach(() => {
    for (const w of watches.splice(0)) w.release();
  });
  const watched = async (pid: number): Promise<ProcessWatch> => {
    const w = await watchProcess(pid);
    watches.push(w);
    return w;
  };

  beforeAll(async () => {
    const [rule] = await db
      .insert(approvalRules)
      .values({
        entityId: seed.entityId,
        agentId: null,
        toolName: 'run_command',
        action: 'auto_approve',
      })
      .returning();
    if (!rule) throw new Error('Failed to insert auto_approve rule');
    ruleId = rule.id;
    await writeFile(
      join(workspaceDir, 'long.js'),
      "const fs = require('fs'); fs.writeFileSync(process.argv[2], String(process.pid)); let n = 0; setInterval(() => fs.writeFileSync(process.argv[2] + '.count', String(++n)), 100);\n",
    );
    await writeFile(
      join(workspaceDir, 'server.js'),
      "const fs = require('fs'); require('http').createServer((q, s) => s.end('pong ' + process.pid)).listen(Number(process.argv[2]), '127.0.0.1', () => { fs.writeFileSync(process.argv[3], String(process.pid)); setInterval(() => fs.appendFileSync(process.argv[3] + '.beat', '.'), 100); });\n",
    );
    await writeFile(
      join(workspaceDir, 'waitfor.js'),
      "const fs = require('fs'); const t = Date.now(); (function poll() { if (fs.existsSync(process.argv[2])) return; if (Date.now() - t > 20000) process.exit(1); setTimeout(poll, 50); })();\n",
    );
    // La commande 2 constate que le serveur de la commande 1 TOURNE ENCORE, par
    // son battement (un octet qu'il ajoute à un fichier toutes les 100 ms : la
    // taille ne fait que croître, aucune lecture ne voit un fichier tronqué), pas par le
    // réseau : sous le bac à sable de Windows, un serveur qu'une commande lance
    // n'est joignable par personne (limite SANDBOX_NETWORK_SERVER_UNREACHABLE,
    // #1243), et ce cas prouve la DURÉE DE VIE, pas le réseau.
    await writeFile(
      join(workspaceDir, 'alive.js'),
      "const fs = require('fs'); const read = () => { try { return fs.statSync(process.argv[2] + '.beat').size; } catch { return 0; } }; const a = read(); setTimeout(() => { const b = read(); console.log(b > a ? 'alive ' + fs.readFileSync(process.argv[2], 'utf8') : 'stale ' + a + ' ' + b); }, 500);\n",
    );
  });

  afterAll(async () => {
    await db.delete(approvalRules).where(eq(approvalRules.id, ruleId));
  });

  it('Stop during a run_command: the command is killed at once and the job ends cancelled', async () => {
    const job = await createJob();
    const pidFile = join(workspaceDir, `stop-${job.id}.pid`);
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-stop-1',
            toolName: 'run_command',
            args: { purpose: 'a long command', command: `node long.js ${pidFile}` },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-stop-rr', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);
    const started = Date.now();
    const running = executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    await waitFor(pidFile, job.id, running);
    // Relu jusqu'à un entier : le fichier existe avant que son pid y soit écrit.
    const watch = await watched(readCounter(pidFile));
    expect(watch.alive()).toBe(true);
    // Le geste du bouton Stop : le chemin d'annulation unique.
    await cancelJobTree(db as unknown as Parameters<typeof cancelJobTree>[0], {
      entityId: seed.entityId,
      jobId: job.id,
    });
    const result = await running;
    expect(['cancelled', 'already_handled']).toContain(result.status);
    // Le run_command durait 300 s par défaut : le Stop l'a coupé bien avant.
    expect(Date.now() - started).toBeLessThan(60_000);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(watch.alive()).toBe(false);
    // Le compteur qu'elle écrivait toutes les 100 ms ne monte plus.
    const frozen = await readFile(`${pidFile}.count`, 'utf8');
    await new Promise((r) => setTimeout(r, 400));
    expect(await readFile(`${pidFile}.count`, 'utf8')).toBe(frozen);
    expect(openJobProcessScopeIds()).not.toContain(job.id);
  });

  // Sous Windows sans bac à sable aussi (#755) : le Job Object du job tient le
  // serveur que `start /b` a détaché, et la fin du job le tue.
  it('a server started by command 1 is still running at command 2 of the same job, then dies when the job completes', async () => {
    const job = await createJob();
    const port = 40_000 + Math.floor(Math.random() * 20_000);
    const info = join(workspaceDir, `server-${job.id}.pid`);
    const start =
      process.platform === 'win32'
        ? `start "" /b "${node}" server.js ${port} ${info} && node waitfor.js ${info}`
        : `"${node}" server.js ${port} ${info} > /dev/null 2>&1 & node waitfor.js ${info}`;
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-life-1',
            toolName: 'run_command',
            args: { purpose: 'start a local server', command: start },
          },
        ],
      },
      {
        toolCalls: [
          {
            toolCallId: 'tc-life-2',
            toolName: 'run_command',
            args: { purpose: 'check the local server', command: `node alive.js ${info}` },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-life-rr', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);
    const running = executeJob(job.id as JobId, makeDeps(llmClient), testEnv);
    // Surveillé pendant que le job tourne, le serveur vivant : lu après la fin
    // du job, son pid aurait déjà pu être redonné.
    await waitFor(info, job.id, running);
    const pid = readCounter(info);
    const watch = await watched(pid);
    const result = await running;
    expect(result.status).toBe('completed');
    // La commande 2 a vu le serveur de la commande 1 en vie : sa sortie est
    // dans le tool_result que l'agent a lu.
    const [row] = await db
      .select({ messages: agentJobs.messages })
      .from(agentJobs)
      .where(eq(agentJobs.id, job.id));
    expect(JSON.stringify(row?.messages)).toContain(`alive ${pid}`);
    // Le job fini, le serveur est mort, et le périmètre fermé.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(watch.alive()).toBe(false);
    expect(openJobProcessScopeIds()).not.toContain(job.id);
  });
});
