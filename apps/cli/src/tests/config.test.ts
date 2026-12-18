// config.test.ts — Zod validation + file I/O round-trip

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  ConfigSchema,
  mintMissingSecrets,
  parseConfig,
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

// ── The secrets a config from an older version lacks ──────────────────────────
//
// Added by `up`, through `updateConfig` (`mintMissingSecrets`), under the
// config lock. `readConfig` only reads: it used to add them and write the file
// back from every command that read it, outside any lock (review of #1251,
// pass 2).

describe('mintMissingSecrets through updateConfig (serverActionsKey, M-4 authSecret)', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const onDisk = () => JSON.parse(readFileSync(configFile, 'utf-8')) as Record<string, unknown>;

  it('mints both when absent, persists them, and leaves every other field as it was', async () => {
    writeFileSync(configFile, JSON.stringify({ ...VALID_CONFIG, extra: 'kept' }), 'utf-8');

    await updateConfig((cur) => mintMissingSecrets(cur!), configFile);

    const written = onDisk();
    for (const key of ['serverActionsKey', 'authSecret']) {
      expect(typeof written[key]).toBe('string');
      expect(Buffer.from(written[key] as string, 'base64')).toHaveLength(32);
    }
    // Distinct from workerSecret — the whole point of M-4.
    expect(written['authSecret']).not.toBe(written['workerSecret']);
    expect(written).toMatchObject(JSON.parse(JSON.stringify({ ...VALID_CONFIG, extra: 'kept' })));
    expect(readConfig(configFile)?.authSecret).toBe(written['authSecret']);
  });

  it('keeps existing ones, and writes nothing when both are there', async () => {
    const serverActionsKey = Buffer.alloc(32, 0x42).toString('base64');
    const authSecret = Buffer.alloc(32, 0x24).toString('base64');
    const content = JSON.stringify({ ...VALID_CONFIG, serverActionsKey, authSecret });
    writeFileSync(configFile, content, 'utf-8');

    await updateConfig((cur) => mintMissingSecrets(cur!), configFile);

    expect(readFileSync(configFile, 'utf-8')).toBe(content);
  });

  it('readConfig reads only: a config without them is returned as it is, and not written', () => {
    const content = JSON.stringify(VALID_CONFIG);
    writeFileSync(configFile, content, 'utf-8');
    expect(readConfig(configFile)?.authSecret).toBeUndefined();
    expect(readFileSync(configFile, 'utf-8')).toBe(content);
  });
});

// ── config.json permissions (M-5) ─────────────────────────────────────────────

describe('updateConfig — file permissions (M-5)', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes config.json with mode 0600 (the Windows ACL: nodal-config-file.test.ts)', async () => {
    await updateConfig(() => VALID_CONFIG, configFile);

    expect(readConfig(configFile)?.ports).toEqual(VALID_CONFIG.ports);
    if (process.platform === 'win32') return;
    const mode = statSync(configFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

// ── A config that does not validate (CONFIG_INVALID) ──────────────────────────

describe('parseConfig', () => {
  it('names the file and the field, and never stands in defaults', () => {
    expect(() => parseConfig({ ...VALID_CONFIG, ports: { web: 80 } }, '/x/config.json')).toThrow(
      /CONFIG_INVALID: \/x\/config\.json does not hold valid settings .*ports/,
    );
    expect(parseConfig(VALID_CONFIG, '/x/config.json').ports).toEqual(VALID_CONFIG.ports);
  });
});
