// lan-yolo-code-execution.test.ts — le FREIN d'auto-exécution
// (`entities.auto_run_paused`, 0082) doit couvrir TOUS les builtins
// d'exécution de code — run_command, run_skill_script, skill_file_write… —
// pas seulement run_command (héritage du Fix #6, audit EX-1 : sans règle
// injectée, la relaxation d'autonomie d'executeTool, gardée par
// `!matchedRule`, auto-approuvait ces outils malgré le frein).
//
// INVERSION 0082 (décision Quentin 24/08) : l'ancien lan_command_yolo était
// une pré-condition (défaut = tout bloqué hors local-trust tant que l'owner
// n'avait pas « débloqué »). auto_run_paused est un frein : défaut = les
// règles/relaxations s'appliquent ; enclenché = tout demande approbation.
// Ces tests prouvent les deux directions : frein enclenché → suspension
// (règle require_approval injectée en 8b, qui bat aussi fully_autonomous) ;
// frein relâché → l'autonomie du workspace s'applique à nouveau.
// Harness copied verbatim from run-command-flow.test.ts.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV3 } from 'ai/test';
import { generateText } from 'ai';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { and, eq } from '@nodal-agents/db';
import {
  agentJobs,
  agents,
  approvalRequests,
  approvalRules,
  agentSkills,
  agentSkillAssignments,
  agentWorkspaces,
  entities,
} from '@nodal-agents/db';
import {
  createToolRegistry,
  registerBuiltins,
  isCodeExecutionTool,
  CODE_EXECUTION_TOOL_NAMES,
} from '@nodal-agents/tools';
import { createEmbeddingClient } from '@nodal-agents/llm';
import { LocalTrustProvider } from '@nodal-agents/auth';
import { DEFAULT_ROOT_GRANTS } from '@nodal-agents/shared';
import type { RunnerDeps } from '../../deps.ts';
import type { RunnerEnv } from '../../env.ts';
import { executeJob } from '../../job/execute.ts';
import { skillStoreDir } from '../../skills/store-dir.ts';
import type { JobId } from '@nodal-agents/orchestration';

// ─── LLM client interception (verbatim from run-command-flow.test.ts) ────────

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
          'lan-yolo-code-execution.test: no active LLM client — call setActiveLlmClient() first',
        );
      return active;
    },
  };
});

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

// local-auth = non-local-trust: the LAN master-switch is actually enforced.
const lanEnv: RunnerEnv = {
  DATABASE_URL: 'test://local',
  LLM_PROVIDER: 'anthropic',
  LLM_MODEL: 'mock',
  LLM_API_KEY: 'test-key',
  LLM_BASE_URL: undefined,
  EMBEDDING_PROVIDER: 'keyword',
  EMBEDDING_MODEL: undefined,
  EMBEDDING_BASE_URL: undefined,
  AUTH_MODE: 'local-auth',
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
/** The skill this agent may write files into, installed in its store. */
let writableSkillSlug: string;

beforeAll(async () => {
  const result = await spinUpTestDb();
  db = result.db;
  seed = await seedMinimal(db);

  await db.update(agents).set({ role: 'agent' }).where(eq(agents.id, seed.agentId));

  workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'nodal-lanyolo-')));
  await db.insert(agentWorkspaces).values({
    agentId: seed.agentId,
    entityId: seed.entityId,
    label: 'ws',
    path: workspaceDir,
    position: 0,
  });

  // Skill with scripts_authorized=true for this agent — the ONLY thing that
  // makes run_skill_script show up in the agent's whitelist (execute.ts
  // scriptAuthorizedSkillSlugs). Slug/name suffixed to stay unique across runs.
  const ts = Date.now();
  const [skillRow] = await db
    .insert(agentSkills)
    .values({
      entityId: seed.entityId,
      name: `Lan yolo script skill ${ts}`,
      slug: `lan-yolo-script-skill-${ts}`,
      content: 'a skill with a bundled script',
    })
    .returning();
  if (!skillRow) throw new Error('Failed to insert skill');

  await db.insert(agentSkillAssignments).values({
    entityId: seed.entityId,
    agentId: seed.agentId,
    skillId: skillRow.id,
    scriptsAuthorized: true,
  });

  // A second skill, files_writable=true — the ONLY thing that makes
  // skill_file_write show up in the agent's whitelist (execute.ts
  // fileWritableSkillSlugs), for the skill_file_write master-switch coverage.
  const [writableSkillRow] = await db
    .insert(agentSkills)
    .values({
      entityId: seed.entityId,
      name: `Lan yolo writable skill ${ts}`,
      slug: `lan-yolo-writable-skill-${ts}`,
      content: 'a skill with writable files',
    })
    .returning();
  if (!writableSkillRow) throw new Error('Failed to insert writable skill');
  writableSkillSlug = writableSkillRow.slug;
  // Installed on disk: since #1252 the file a skill_file_write call writes is
  // resolved before the approval gate, and a skill with no files cannot be
  // written whoever approves (refused before any card).
  await mkdir(join(skillStoreDir(seed.entityId), writableSkillSlug), { recursive: true });

  await db.insert(agentSkillAssignments).values({
    entityId: seed.entityId,
    agentId: seed.agentId,
    skillId: writableSkillRow.id,
    filesWritable: true,
  });

  // destructive_gate autonomy: WITHOUT the fix, this is exactly the level that
  // relaxes run_skill_script to auto_approve (isHeavy=false for that tool in
  // packages/tools/src/execute.ts) once no rule matches it.
  await db
    .update(entities)
    .set({ rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' } })
    .where(eq(entities.id, seed.entityId));
});

afterAll(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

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
      task: 'run a skill script',
      status: 'pending',
      messages: [],
      chainCount: 0,
    })
    .returning();
  if (!job) throw new Error('Failed to create test job');
  return job;
}

// Each case runs an agent whose rows were written under the level it sets
// (#917): the rows are written when the job starts, from that level, and an
// agent keeps its rows from one job to the next. Without this reset the first
// case's level would decide for every case after it.
beforeEach(async () => {
  await db.delete(approvalRules).where(eq(approvalRules.agentId, seed.agentId));
});

describe('Auto-run brake — code-execution tools beyond run_command', () => {
  it('run_skill_script under destructive_gate + brake ENGAGED → suspends for approval (never auto-executes)', async () => {
    // Le propriétaire a enclenché le frein d'urgence du workspace.
    await db.update(entities).set({ autoRunPaused: true }).where(eq(entities.id, seed.entityId));

    const job = await createJob();

    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-rss-1',
            toolName: 'run_skill_script',
            args: {
              purpose: 'run the skill script for the test',
              skill: 'does-not-need-to-exist-on-disk', // never resolved — gate blocks before execute()
              script: 'scripts/run.py',
            },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-rr-1', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    try {
      // Frein enclenché : 8b injecte une règle require_approval pour
      // run_skill_script (aucune règle matched avant), ce qui bat AUSSI la
      // relaxation destructive_gate d'executeTool (gardée par `!matchedRule`).
      // Sans le frein, cet appel filerait jusqu'à 'completed'.
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status).toBe('awaiting_approval');

      const approvalRows = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      const pending = approvalRows.find(
        (r) => r.toolName === 'run_skill_script' && r.status === 'pending',
      );
      expect(pending).toBeDefined();
      // Never reached executeTool's execute() branch, so it was never stamped run.
      expect(pending!.executedAt).toBeNull();
    } finally {
      await db.update(entities).set({ autoRunPaused: false }).where(eq(entities.id, seed.entityId));
    }
  });

  it('run_skill_script under fully_autonomous + brake RELEASED → STILL suspends (autonomy never grants code execution)', async () => {
    // CORRECTIF (revue P0 du 25/08, finding bloquant). Ce test affirmait
    // l'inverse — « frein relâché + fully_autonomous → tourne sans humain » —
    // et gravait ainsi une ESCALADE DE PRIVILÈGE comme comportement attendu :
    // sur une install réseau, l'autonomie du workspace suffisait à exécuter
    // du shell sans qu'aucun toggle Yolo par agent n'ait été tourné.
    //
    // Avant l'inversion du modèle à deux clés (#24), le runner injectait un
    // require_approval sur les outils de code à chaque job hors local-trust ;
    // ce matchedRule synthétique bloquait la relaxation d'autonomie. En
    // rendant l'injection conditionnelle au frein, la #24 a rouvert le
    // chemin. Le durcissement vit désormais dans executeTool
    // (isCodeExecutionTool) : l'autonomie décrit une TOLÉRANCE générale, elle
    // ne vaut jamais consentement à exécuter du code arbitraire — ce
    // consentement-là s'exprime UNIQUEMENT par une règle explicite par agent.
    await db
      .update(entities)
      .set({
        autoRunPaused: false,
        rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'fully_autonomous' },
      })
      .where(eq(entities.id, seed.entityId));

    try {
      const job = await createJob();

      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rss-2',
              toolName: 'run_skill_script',
              args: {
                purpose: 'run the skill script for the test',
                skill: 'nonexistent-skill-slug',
                script: 'scripts/run.py',
              },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-2', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      // Le job SUSPEND : aucune règle explicite ne couvre run_skill_script, et
      // l'autonomie ne peut plus relaxer un outil d'exécution de code.
      expect(
        result.status,
        'l’autonomie du workspace a auto-approuvé un outil d’exécution de code',
      ).toBe('awaiting_approval');

      const pendingApprovals = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      const pending = pendingApprovals.find((r) => r.status === 'pending');
      expect(pending, 'aucune demande d’approbation créée').toBeDefined();
      expect(pending!.toolName).toBe('run_skill_script');
      // Rien n'a tourné : la preuve qui compte, pas un compteur d'appels.
      expect(pending!.executedAt).toBeNull();
    } finally {
      await db
        .update(entities)
        .set({
          autoRunPaused: false,
          rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' },
        })
        .where(eq(entities.id, seed.entityId));
    }
  });

  it('skill_file_write under fully_autonomous + brake ENGAGED → suspends for approval (never auto-executes)', async () => {
    // skill_file_write declares riskLevel:'destructive', so destructive_gate
    // ALREADY gates it on its own (isHeavy = tool.riskLevel === 'destructive'
    // for any tool that isn't run_command/run_skill_script) — that path doesn't
    // exercise the brake. fully_autonomous is the level that relaxes EVERY
    // require_approval unconditionally (no riskLevel check at all), so it's
    // the one that would auto-execute skill_file_write without the brake.
    await db
      .update(entities)
      .set({
        rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'fully_autonomous' },
        autoRunPaused: true,
      })
      .where(eq(entities.id, seed.entityId));

    try {
      const job = await createJob();

      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-sfw-1',
              toolName: 'skill_file_write',
              args: {
                purpose: 'write a file into the skill for the test',
                // Installed and writable: the target resolves, so the only
                // thing that can hold the call is the gate under test.
                skill: writableSkillSlug,
                path: 'workflows/whatever.json',
                content: '{}',
              },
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

      // Frein enclenché : 8b injecte une règle require_approval pour
      // skill_file_write aussi, ce qui bat la relaxation fully_autonomous.
      // Sans le frein, cet appel filerait jusqu'à 'completed'.
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status).toBe('awaiting_approval');

      const approvalRows = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      const pending = approvalRows.find(
        (r) => r.toolName === 'skill_file_write' && r.status === 'pending',
      );
      expect(pending).toBeDefined();
      expect(pending!.executedAt).toBeNull();
    } finally {
      // Restore the shared fixture state for any test that runs after this one.
      await db
        .update(entities)
        .set({
          rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' },
          autoRunPaused: false,
        })
        .where(eq(entities.id, seed.entityId));
    }
  });
});

// ─── L'autonomie n'accorde JAMAIS l'exécution de code (revue P0, 25/08) ──────
// Le finding bloquant portait sur run_command et code_task autant que sur
// run_skill_script : sur une install réseau, `fully_autonomous` + zéro règle
// suffisait à exécuter du shell. On épingle les deux outils vedettes, plus la
// contrepartie qui doit RESTER vraie : une règle explicite par agent (le
// toggle Yolo) autorise bien l'exécution — sinon le correctif aurait cassé la
// fonctionnalité au lieu de la borner.

describe('Autonomy never grants code execution (P0 review fix)', () => {
  // run_command n'entre dans la whitelist d'un agent que via un skill qui le
  // déclare en requiredBuiltins (execute.ts calcule la palette par job).
  beforeAll(async () => {
    const ts = Date.now();
    const [skillRow] = await db
      .insert(agentSkills)
      .values({
        entityId: seed.entityId,
        name: `Command execution p0 ${ts}`,
        slug: `command-execution-p0-${ts}`,
        content: 'run shell commands and delegate coding',
        requiredBuiltins: ['run_command', 'code_task'],
      })
      .returning();
    await db.insert(agentSkillAssignments).values({
      entityId: seed.entityId,
      agentId: seed.agentId,
      skillId: skillRow!.id,
    });
  });

  it('run_command under fully_autonomous, no rule → suspends for approval', async () => {
    await db
      .update(entities)
      .set({
        autoRunPaused: false,
        rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'fully_autonomous' },
      })
      .where(eq(entities.id, seed.entityId));

    try {
      const job = await createJob();
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-auto',
              toolName: 'run_command',
              args: { purpose: 'list files', command: 'echo hello' },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-auto', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status).toBe('awaiting_approval');

      const [pending] = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      expect(pending).toBeDefined();
      expect(pending!.toolName).toBe('run_command');
      expect(pending!.executedAt).toBeNull();
    } finally {
      await db
        .update(entities)
        .set({ rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' } })
        .where(eq(entities.id, seed.entityId));
    }
  });

  it('les SEPT outils d’exécution de code sont hors de portée de la relaxation', () => {
    // Le chemin d'intégration est prouvé ci-dessus par run_command et par
    // run_skill_script ; ici on fige la LISTE elle-même, qui est ce qu'un
    // futur ajout d'outil risque d'oublier. (code_task ne peut pas passer par
    // executeJob dans ce harnais : son preflight de sandbox refuse avant même
    // la porte d'approbation, donc il n'y prouverait rien.)
    for (const name of [
      'run_command',
      'code_task',
      'run_skill_script',
      'skill_file_write',
      'create_mcp',
      'attach_mcp',
      // DÉCLARER une commande de preuve la fait exécuter plus tard, à la
      // finalisation, hors de tout flux d'approbation : l'autonomie ne doit pas
      // plus pouvoir la relâcher que `run_command` (revue Codex, PR #49).
      'declare_verification',
    ]) {
      expect(isCodeExecutionTool(name), `${name} peut être auto-approuvé par l’autonomie`).toBe(
        true,
      );
    }
    // Et un outil ordinaire reste relaxable — le correctif borne, il ne gèle pas.
    expect(isCodeExecutionTool('web_search')).toBe(false);
    expect(isCodeExecutionTool('file_write')).toBe(false);

    // La liste EXPORTÉE est la même que celle du prédicat, et c'est elle que le
    // frein d'urgence du runner consomme désormais (revue sécurité du 25/08).
    // Elle vivait en double — un tableau recopié dans apps/runner/src/job/
    // execute.ts. Deux copies identiques ce jour-là, rien qui verrouille
    // l'égalité : un outil ajouté ici mais oublié là-bas serait resté balayable
    // par une règle wildcard malgré le bouton rouge.
    expect([...CODE_EXECUTION_TOOL_NAMES].sort()).toEqual(
      [
        'attach_mcp',
        'code_task',
        'create_mcp',
        'declare_verification',
        'run_command',
        'run_skill_script',
        'skill_file_write',
      ].sort(),
    );
    for (const name of CODE_EXECUTION_TOOL_NAMES) {
      expect(isCodeExecutionTool(name)).toBe(true);
    }
  });

  it('un wildcard « * » auto_approve n’autorise PAS l’exécution de code', async () => {
    // La porte dérobée de la même escalade (revue sécurité du 25/08) : une
    // règle `*` auto_approve est attrapée en priorité 5/6, devient un
    // matchedRule, et la garde d'autonomie — protégée par `!matchedRule` — ne
    // s'appliquait donc plus. Un blanc-seing « tout auto » redonnait le shell.
    await db
      .update(entities)
      .set({
        autoRunPaused: false,
        rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'fully_autonomous' },
      })
      .where(eq(entities.id, seed.entityId));
    // Les DEUX portées du wildcard : agent (priorité 5) et entité (priorité 6).
    // La neutralisation ne regarde pas la portée — les deux passent par le même
    // chemin — mais les deux lignes sont posées ensemble pour que le test tombe
    // si l'une des deux branches était un jour traitée à part.
    await db.insert(approvalRules).values([
      { entityId: seed.entityId, agentId: seed.agentId, toolName: '*', action: 'auto_approve' },
      { entityId: seed.entityId, agentId: null, toolName: '*', action: 'auto_approve' },
    ]);

    const job = await createJob();
    const llmClient = makeMockLlmClient([
      {
        toolCalls: [
          {
            toolCallId: 'tc-wild-1',
            toolName: 'run_command',
            args: { command: 'echo bonjour', purpose: 'prouver que le wildcard ne suffit pas' },
          },
        ],
      },
      {
        text: 'Done.',
        toolCalls: [
          { toolCallId: 'tc-wild-rr', toolName: 'return_result', args: { status: 'success' } },
        ],
      },
    ]);

    try {
      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status, 'le wildcard a laissé filer la commande').toBe('awaiting_approval');

      const [pending] = await db
        .select()
        .from(approvalRequests)
        .where(
          and(eq(approvalRequests.jobId, job.id), eq(approvalRequests.toolName, 'run_command')),
        );
      expect(
        pending,
        'aucune demande d’approbation : le wildcard a exécuté le shell',
      ).toBeDefined();
      expect(pending!.executedAt, 'la commande a été exécutée malgré la demande').toBeNull();
    } finally {
      await db
        .delete(approvalRules)
        .where(and(eq(approvalRules.entityId, seed.entityId), eq(approvalRules.toolName, '*')));
      await db
        .update(entities)
        .set({ rootGrants: DEFAULT_ROOT_GRANTS })
        .where(eq(entities.id, seed.entityId));
    }
  });

  it('une RÈGLE EXPLICITE par agent autorise toujours (le Yolo n’est pas cassé)', async () => {
    await db
      .update(entities)
      .set({
        autoRunPaused: false,
        rootGrants: { ...DEFAULT_ROOT_GRANTS, autonomy: 'destructive_gate' },
      })
      .where(eq(entities.id, seed.entityId));
    await db.insert(approvalRules).values({
      entityId: seed.entityId,
      agentId: seed.agentId,
      toolName: 'run_command',
      action: 'auto_approve',
    });

    try {
      const job = await createJob();
      const llmClient = makeMockLlmClient([
        {
          toolCalls: [
            {
              toolCallId: 'tc-rc-rule',
              toolName: 'run_command',
              args: { purpose: 'say hello', command: 'echo hello' },
            },
          ],
        },
        {
          text: 'Done.',
          toolCalls: [
            { toolCallId: 'tc-rr-rule', toolName: 'return_result', args: { status: 'success' } },
          ],
        },
      ]);

      const result = await executeJob(job.id as JobId, makeDeps(llmClient), lanEnv);
      expect(result.status, 'la règle explicite par agent ne suffit plus').toBe('completed');

      const pendings = await db
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.jobId, job.id));
      expect(pendings.find((r) => r.status === 'pending')).toBeUndefined();
    } finally {
      await db
        .delete(approvalRules)
        .where(
          and(eq(approvalRules.entityId, seed.entityId), eq(approvalRules.toolName, 'run_command')),
        );
    }
  });
});
