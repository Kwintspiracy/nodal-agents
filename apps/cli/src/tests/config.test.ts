// config.test.ts — Zod validation + file I/O round-trip

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  ConfigSchema,
  mintMissingSecrets,
  readConfig,
  writeConfig,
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

// ── readConfig reads; the missing secrets are minted by `up` ─────────────────

describe('readConfig reads, and writes nothing', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a config made by an older version, without serverActionsKey and authSecret: read as it is, the file untouched', () => {
    const bytes = JSON.stringify(VALID_CONFIG, null, 2);
    writeFileSync(configFile, bytes, 'utf-8');

    const result = readConfig(configFile);

    expect(result).toEqual(ConfigSchema.parse(VALID_CONFIG));
    expect(result!.serverActionsKey).toBeUndefined();
    expect(result!.authSecret).toBeUndefined();
    expect(readFileSync(configFile, 'utf-8')).toBe(bytes);
  });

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

  it('writeConfig + readConfig round-trips both secrets', () => {
    const cfg: Config = {
      ...VALID_CONFIG,
      serverActionsKey: Buffer.alloc(32, 0x99).toString('base64'),
      authSecret: Buffer.alloc(32, 0x11).toString('base64'),
    };
    writeConfig(cfg, configFile);
    expect(readConfig(configFile)).toEqual(ConfigSchema.parse(cfg));
  });
});

describe('mintMissingSecrets', () => {
  const isSecret = (v: string | undefined) =>
    v !== undefined && v.length === 44 && Buffer.from(v, 'base64').length === 32;

  it('adds both to a config without either, and changes nothing else', () => {
    const out = mintMissingSecrets(VALID_CONFIG)!;
    expect(isSecret(out.serverActionsKey)).toBe(true);
    expect(isSecret(out.authSecret)).toBe(true);
    // M-4: the auth secret is its own, never the worker secret.
    expect(out.authSecret).not.toBe(out.workerSecret);
    expect(out.authSecret).not.toBe(out.serverActionsKey);
    const { serverActionsKey: _k, authSecret: _a, ...rest } = out;
    expect(rest).toEqual(VALID_CONFIG);
  });

  it('adds only the one that is missing', () => {
    const authSecret = Buffer.alloc(32, 0x24).toString('base64');
    const out = mintMissingSecrets({ ...VALID_CONFIG, authSecret })!;
    expect(out.authSecret).toBe(authSecret);
    expect(isSecret(out.serverActionsKey)).toBe(true);

    const serverActionsKey = Buffer.alloc(32, 0x42).toString('base64');
    const out2 = mintMissingSecrets({ ...VALID_CONFIG, serverActionsKey })!;
    expect(out2.serverActionsKey).toBe(serverActionsKey);
    expect(isSecret(out2.authSecret)).toBe(true);
  });

  it('null when both are there: nothing to write', () => {
    expect(
      mintMissingSecrets({
        ...VALID_CONFIG,
        serverActionsKey: Buffer.alloc(32, 0x42).toString('base64'),
        authSecret: Buffer.alloc(32, 0x24).toString('base64'),
      }),
    ).toBeNull();
  });

  it('two configs get different secrets', () => {
    expect(mintMissingSecrets(VALID_CONFIG)!.authSecret).not.toBe(
      mintMissingSecrets(VALID_CONFIG)!.authSecret,
    );
  });
});

// ── config.json permissions (M-5) ─────────────────────────────────────────────

describe('writeConfig — file permissions (M-5)', () => {
  let tmpDir: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nodalai-config-test-'));
    configFile = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes config.json with mode 0600 (POSIX only — Windows ignores chmod)', () => {
    writeConfig(VALID_CONFIG, configFile);

    if (process.platform === 'win32') {
      // NTFS ACLs, not POSIX mode bits, protect the file on Windows — no
      // meaningful assertion here beyond "the write succeeded".
      expect(readFileSync(configFile, 'utf-8').length).toBeGreaterThan(0);
      return;
    }

    const mode = statSync(configFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
