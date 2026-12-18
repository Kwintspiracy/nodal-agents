// config.test.ts — Zod validation + file I/O round-trip

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { makeFolderPrivate } from '@nodal-agents/shared/private-folder';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  ConfigSchema,
  completeConfig,
  createConfig,
  readConfig,
  updateConfig,
  type Config,
} from '../lib/config.ts';

// ── Sample valid config ───────────────────────────────────────────────────────

const VALID_CONFIG: Config = {
  llm: {
    provider: 'ollama',
    baseURL: 'http://localhost:11434',
    model: 'llama3.2',
    apiKey: undefined,
  },
  ports: {
    web: 3000,
    runner: 3001,
    postgres: 25432,
  },
  workerSecret: 'a'.repeat(32),
  bind: 'loopback',
};

// ── Schema validation ─────────────────────────────────────────────────────────

describe('ConfigSchema', () => {
  it('accepts a valid config', () => {
    expect(() => ConfigSchema.parse(VALID_CONFIG)).not.toThrow();
  });

  it('rejects missing llm.provider', () => {
    const bad = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, provider: 'unsupported-provider' } };
    const result = ConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('rejects invalid baseURL', () => {
    const bad = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, baseURL: 'not-a-url' } };
    const result = ConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('rejects empty model', () => {
    const bad = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, model: '' } };
    const result = ConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('rejects workerSecret shorter than 32 chars', () => {
    const bad = { ...VALID_CONFIG, workerSecret: 'tooshort' };
    const result = ConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('rejects port out of range', () => {
    const bad = { ...VALID_CONFIG, ports: { ...VALID_CONFIG.ports, web: 80 } };
    const result = ConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('allows apiKey to be omitted', () => {
    const noKey = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, apiKey: undefined } };
    const result = ConfigSchema.safeParse(noKey);
    expect(result.success).toBe(true);
  });

  it('allows apiKey to be present', () => {
    const withKey = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, apiKey: 'sk-test-123' } };
    const result = ConfigSchema.safeParse(withKey);
    expect(result.success).toBe(true);
  });

  it('accepts bind=lan with bearerToken', () => {
    const lan: Config = { ...VALID_CONFIG, bind: 'lan', bearerToken: 'some-token' };
    expect(() => ConfigSchema.parse(lan)).not.toThrow();
  });

  it('accepts config without llm section (Brique 25: llm is optional)', () => {
    const noLlm: Config = {
      ...VALID_CONFIG,
      llm: undefined,
    };
    const result = ConfigSchema.safeParse(noLlm);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.llm).toBeUndefined();
    }
  });

  it('preserves all providers in the enum', () => {
    const providers = [
      'ollama',
      'lm-studio',
      'jan-ai',
      'llamacpp',
      'vllm',
      'openai-compatible',
      'anthropic',
      'openai',
      'openrouter',
    ] as const;
    for (const provider of providers) {
      const cfg = { ...VALID_CONFIG, llm: { ...VALID_CONFIG.llm, provider } };
      expect(ConfigSchema.safeParse(cfg).success).toBe(true);
    }
  });
});

// ── File I/O round-trip ───────────────────────────────────────────────────────

describe('config file I/O', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips a valid config through JSON', () => {
    const configFile = join(tmpDir, 'config.json');
    writeFileSync(configFile, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');

    const raw = JSON.parse(readFileSync(configFile, 'utf-8')) as unknown;
    const parsed = ConfigSchema.parse(raw);

    expect(parsed.llm?.provider).toBe(VALID_CONFIG.llm?.provider);
    expect(parsed.llm?.model).toBe(VALID_CONFIG.llm?.model);
    expect(parsed.ports.web).toBe(3000);
    expect(parsed.workerSecret).toBe(VALID_CONFIG.workerSecret);
  });

  it('returns correct defaults for ports', () => {
    const partial = {
      llm: VALID_CONFIG.llm,
      ports: { web: 3000, runner: 3001, postgres: 25432 },
      workerSecret: 'a'.repeat(32),
      bind: 'loopback',
    };
    const result = ConfigSchema.parse(partial);
    expect(result.ports.web).toBe(3000);
    expect(result.ports.runner).toBe(3001);
    expect(result.ports.postgres).toBe(25432);
  });
});

// ── What an older config lacks (serverActionsKey, authSecret) ─────────────────

describe('completeConfig: the secrets an older config lacks, through the one writer @cap:installer-et-demarrer/moteur', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    // As Nodal opens its folder: private, so the config (secrets) may go there.
    makeFolderPrivate(tmpDir);
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('readConfig is a reader: an older config is returned as it is, and the file is not touched', () => {
    // A config WITHOUT serverActionsKey nor authSecret (a pre-existing install).
    const text = JSON.stringify(VALID_CONFIG, null, 2);
    writeFileSync(configFile, text, 'utf-8');

    const result = readConfig(configFile);
    expect(result).toEqual(ConfigSchema.parse(VALID_CONFIG));
    expect(result?.serverActionsKey).toBeUndefined();
    expect(result?.authSecret).toBeUndefined();
    expect(readFileSync(configFile, 'utf-8')).toBe(text);
    expect(existsSync(`${configFile}.last-good`)).toBe(false);
  });

  // From main's tests of #1251, kept when `mintMissingSecrets` gave way to
  // `completeConfig` on this branch (#1217).
  it('keeps the secrets the file holds, read after read', () => {
    const serverActionsKey = Buffer.alloc(32, 0x42).toString('base64');
    const authSecret = Buffer.alloc(32, 0x24).toString('base64');
    writeFileSync(
      configFile,
      JSON.stringify({ ...VALID_CONFIG, serverActionsKey, authSecret }, null, 2),
      'utf-8',
    );
    for (const read of [readConfig(configFile), readConfig(configFile)]) {
      expect(read?.serverActionsKey).toBe(serverActionsKey);
      expect(read?.authSecret).toBe(authSecret);
    }
  });

  it('created, then read: both secrets round-trip', () => {
    const cfg: Config = {
      ...VALID_CONFIG,
      serverActionsKey: Buffer.alloc(32, 0x99).toString('base64'),
      authSecret: Buffer.alloc(32, 0x11).toString('base64'),
    };
    createConfig(cfg, configFile, {
      pgData: join(tmpDir, 'pg-data'),
      masterKey: join(tmpDir, 'secrets.key'),
    });
    expect(readConfig(configFile)).toEqual(ConfigSchema.parse(cfg));
  });

  it('adds both to a config without either, and changes nothing else', async () => {
    writeFileSync(configFile, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');
    const { serverActionsKey: _k, authSecret: _a, ...rest } = await completeConfig(configFile);
    expect(rest).toEqual(ConfigSchema.parse(VALID_CONFIG));
  });

  it('adds only the one that is missing, whichever it is', async () => {
    const authSecret = Buffer.alloc(32, 0x24).toString('base64');
    writeFileSync(configFile, JSON.stringify({ ...VALID_CONFIG, authSecret }, null, 2), 'utf-8');
    const out = await completeConfig(configFile);
    expect(out.authSecret).toBe(authSecret);
    expect(Buffer.from(out.serverActionsKey!, 'base64')).toHaveLength(32);
  });

  it('two configs get different secrets', async () => {
    const other = join(tmpDir, 'other.json');
    writeFileSync(configFile, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');
    writeFileSync(other, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');
    const a = await completeConfig(configFile);
    const b = await completeConfig(other);
    expect(a.authSecret).not.toBe(b.authSecret);
    expect(a.serverActionsKey).not.toBe(b.serverActionsKey);
  });

  it('mints both when absent and persists them, distinct from workerSecret (M-4)', async () => {
    writeFileSync(configFile, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');

    const result = await completeConfig(configFile);
    // 44-char base64 strings (= 32 raw bytes).
    expect(Buffer.from(result.serverActionsKey!, 'base64')).toHaveLength(32);
    expect(Buffer.from(result.authSecret!, 'base64')).toHaveLength(32);
    expect(result.authSecret).not.toBe(result.workerSecret);
    expect(result.authSecret).not.toBe(result.serverActionsKey);
    // Persisted so the next start sees the same keys.
    const onDisk = JSON.parse(readFileSync(configFile, 'utf-8')) as Record<string, unknown>;
    expect(onDisk['serverActionsKey']).toBe(result.serverActionsKey);
    expect(onDisk['authSecret']).toBe(result.authSecret);
  });

  it('mints only the missing one, keeps the other, and writes nothing when both are there', async () => {
    const stableKey = Buffer.alloc(32, 0x42).toString('base64');
    writeFileSync(
      configFile,
      JSON.stringify({ ...VALID_CONFIG, serverActionsKey: stableKey }, null, 2),
      'utf-8',
    );
    const first = await completeConfig(configFile);
    expect(first.serverActionsKey).toBe(stableKey);
    expect(first.authSecret).toBeDefined();

    const text = readFileSync(configFile, 'utf-8');
    const second = await completeConfig(configFile);
    expect(second).toEqual(first);
    expect(readFileSync(configFile, 'utf-8')).toBe(text);
  });

  it('completes the config AS IT IS AT THE WRITE: a field another program changed is kept', async () => {
    writeFileSync(configFile, JSON.stringify(VALID_CONFIG, null, 2), 'utf-8');
    const readEarlier = readConfig(configFile)!;
    // The dashboard switches the network mode after that read.
    await updateConfig((c) => ({ ...c, bind: 'lan', auth: { mode: 'local-auth' } }), configFile);

    const completed = await completeConfig(configFile);
    expect(readEarlier.bind).toBe('loopback');
    expect(completed.bind).toBe('lan');
    expect(readConfig(configFile)?.auth?.mode).toBe('local-auth');
  });
});

// ── config.json permissions (M-5) ─────────────────────────────────────────────

describe('config.json is private to its owner (M-5)', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    // As Nodal opens its folder: private, so the config (secrets) may go there.
    makeFolderPrivate(tmpDir);
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('created and changed with mode 0600 (POSIX; Windows: state-files.test.ts reads the ACL)', async () => {
    createConfig(VALID_CONFIG, configFile, {
      pgData: join(tmpDir, 'pg-data'),
      masterKey: join(tmpDir, 'secrets.key'),
    });
    await updateConfig((c) => ({ ...c, bind: 'lan', auth: { mode: 'local-auth' } }), configFile);
    expect(readConfig(configFile)?.bind).toBe('lan');
    if (process.platform === 'win32') return;
    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    expect(statSync(`${configFile}.last-good`).mode & 0o777).toBe(0o600);
  });
});
