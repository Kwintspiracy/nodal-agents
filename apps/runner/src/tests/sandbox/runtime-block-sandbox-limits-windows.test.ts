// runtime-block-sandbox-limits-windows.test.ts — the agent is told what the
// sandbox MEASURED on this machine, through the real path (#1243).
//
// What a server started in a container allows depends on the machine
// (measured: Windows 10.0.26200 arm64 lets a connection from outside in,
// 26300.10251 x64 does not). The probe measures it, and the `## Runtime` block
// says the clause "a server it starts is reached only by later commands of
// the same job" only where the limit was measured. This file drives the whole
// chain: a fake MXC SDK (the machine, with the ingress refused or not) → the
// REAL probe (`mxcBackend`) → the job's sandbox (`jobProcessScope`) →
// `getDeploymentContext` → the system prompt → the BODY of the request the
// model receives.
//
// The fake SDK's job host runs commands through cmd.exe: Windows only. The CI
// runs it in the `sandbox-windows` job. The case of a probe that never ends
// needs no MXC and runs on every system.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { generateText } from 'ai';
import { createSandbox, jobProcessScope, mxcBackend, type Sandbox } from '@nodal-agents/sandbox';
import { bareMxcProxy, fakeMxcSdk } from '@nodal-agents/test-kit';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { agentJobs, agents, eq } from '@nodal-agents/db';
import { createToolRegistry, registerBuiltins } from '@nodal-agents/tools';
import { createEmbeddingClient } from '@nodal-agents/llm';
import { LocalTrustProvider } from '@nodal-agents/auth';
import type { JobId } from '@nodal-agents/orchestration';
import type { RunnerDeps } from '../../deps.ts';
import type { RunnerEnv } from '../../env.ts';
import { executeJob } from '../../job/execute.ts';

const { getActiveLlmClient, setActiveLlmClient } = vi.hoisted(() => {
  let active: RunnerDeps['llmClient'] | null = null;
  return {
    getActiveLlmClient: () => active,
    setActiveLlmClient: (c: RunnerDeps['llmClient']) => {
      active = c;
    },
  };
});

vi.mock('@nodal-agents/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nodal-agents/llm')>();
  return {
    ...actual,
    createLlmClient: () => {
      const active = getActiveLlmClient();
      if (!active) throw new Error('no active LLM client: call setActiveLlmClient() first');
      return active;
    },
  };
});

/** A model that answers once, and keeps the system prompt of every request it receives. */
function recordingClient(systems: string[]): RunnerDeps['llmClient'] {
  const model = new MockLanguageModelV3({
    provider: 'mock',
    modelId: 'mock',
    doGenerate: async (options) => {
      for (const m of options.prompt) if (m.role === 'system') systems.push(m.content);
      return {
        content: [{ type: 'text', text: 'done' }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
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
      generateText({ ...args, model } as Parameters<typeof generateText>[0]) as ReturnType<
        RunnerDeps['llmClient']['generateText']
      >,
    streamText: () => {
      throw new Error('streamText not supported in mock');
    },
    generateObject: () => {
      throw new Error('generateObject not supported in mock');
    },
  };
}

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

const SERVER_CLAUSE =
  "a server it starts is reached only by later commands of the same job, not from the user's browser";

let db: TestDb;
let seed: Awaited<ReturnType<typeof seedMinimal>>;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  // The probe reads Nodal's ports and database from the environment: notional
  // values, never the owner's stack.
  for (const [name, value] of Object.entries({
    PORT: '39111',
    WEB_PORT: '39112',
    DATABASE_URL: 'postgres://u:notional-0123456789@127.0.0.1:39113/db',
  })) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  ({ db } = await spinUpTestDb());
  seed = await seedMinimal(db);
  await db.update(agents).set({ role: 'agent' }).where(eq(agents.id, seed.agentId));
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Runs one job whose sandbox probes a fake machine, and returns the system prompt the model received. */
async function systemPromptOn(machine: { ingressRefused: boolean }): Promise<{
  system: string;
  limits: string[];
}> {
  const sdk = fakeMxcSdk('run', machine);
  const proxy = await bareMxcProxy();
  try {
    const sandbox = createSandbox(
      mxcBackend(sdk.load, 'proxy', process.execPath, () => Promise.resolve(proxy), sdk.sdkFrom),
      { log: () => undefined },
    );
    const status = await sandbox.status();
    return {
      system: await systemPromptWith(sandbox),
      limits:
        status.state === 'available' ? (status.limits ?? []).map((l) => l.split(':')[0]!) : [],
    };
  } finally {
    await proxy.close();
    sdk.cleanup();
  }
}

/** Runs one job through `executeJob` with this sandbox as its scope's, and returns the system prompt the model received. */
async function systemPromptWith(sandbox: Sandbox): Promise<string> {
  const [job] = await db
    .insert(agentJobs)
    .values({
      entityId: seed.entityId,
      agentId: seed.agentId,
      channel: 'api',
      task: 'say done',
      status: 'pending',
      messages: [],
      chainCount: 0,
    })
    .returning();
  if (!job) throw new Error('no job');
  jobProcessScope(job.id, sandbox);
  const systems: string[] = [];
  const client = recordingClient(systems);
  setActiveLlmClient(client);
  const registry = createToolRegistry();
  registerBuiltins(registry);
  const result = await executeJob(
    job.id as JobId,
    {
      db: db as RunnerDeps['db'],
      llmClient: client,
      embeddingClient: createEmbeddingClient({ provider: 'keyword' }),
      registry,
      authProvider: new LocalTrustProvider(),
      close: async () => {},
    },
    testEnv,
  );
  expect(result.status).toBe('completed');
  expect(systems.length).toBeGreaterThan(0);
  return systems[0]!;
}

// Review of #1249, pass 2 (P1): every turn awaits the sandbox status to build
// its prompt. A probe that never ends must not hold the turn: the state is
// made at the deadline (`createSandbox`), and the job runs. No MXC here: all
// systems.
describe('a probe that never ends does not hold a turn: the state is made at the deadline, and the model receives its request (#1243) @cap:executer-une-commande/moteur', () => {
  it('the job completes, its system prompt is built, without the sandbox clause of a confining machine', async () => {
    const hanging = createSandbox(
      {
        probe: () => new Promise<never>(() => undefined),
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: () => undefined, deadlineMs: 200 },
    );
    const system = await systemPromptWith(hanging);
    expect(await hanging.status()).toMatchObject({
      state: 'unavailable',
      code: 'SANDBOX_PROBE_TIMEOUT',
    });
    expect(system).toContain('## Runtime');
    expect(system).not.toContain('a server it starts');
  }, 60_000);
});

describe.runIf(process.platform === 'win32')(
  'the Runtime block says the server limit only where the probe measured it, in the request the model receives (#1243) @cap:executer-une-commande/moteur',
  () => {
    it('ingress refused on this machine: the probe names the limit, the request carries the clause', async () => {
      const { system, limits } = await systemPromptOn({ ingressRefused: true });
      expect(limits).toContain('SANDBOX_NETWORK_SERVER_SAME_JOB');
      expect(system).toContain(
        `(for example Windows PowerShell 5.1: \`-Proxy $env:HTTPS_PROXY\`); ${SERVER_CLAUSE}.`,
      );
    }, 120_000);

    it('ingress open on this machine: no limit, the request does not carry the clause', async () => {
      const { system, limits } = await systemPromptOn({ ingressRefused: false });
      expect(limits).not.toContain('SANDBOX_NETWORK_SERVER_SAME_JOB');
      expect(limits).not.toContain('SANDBOX_NETWORK_SERVER_UNVERIFIED');
      expect(system).toContain("When Nodal's sandbox confines a command");
      expect(system).toContain('(for example Windows PowerShell 5.1: `-Proxy $env:HTTPS_PROXY`).');
      expect(system).not.toContain('a server it starts');
    }, 120_000);
  },
);
