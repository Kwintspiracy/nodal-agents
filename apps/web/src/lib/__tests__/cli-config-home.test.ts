// cli-config-home.test.ts — le dashboard lit et écrit la configuration de SON
// instance (NODALAI_HOME, que le CLI lui passe), et lit SES journaux.
//
// Une seconde instance dont l'écran Settings réécrirait `~/.nodalai/config.json`
// changerait le réseau ou l'authentification de la première. Le dossier
// personnel pointe dans un temporaire : rien n'est lu ni écrit dans le vrai.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('server-only', () => ({}));

let root: string;
let user: string;
let homeB: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-home-web-'));
  user = join(root, 'user');
  homeB = join(root, 'nodal-b');
  vi.stubEnv('USERPROFILE', user);
  vi.stubEnv('HOME', user);
  vi.stubEnv('NODALAI_HOME', homeB);
  vi.stubEnv('NODALAI_CONFIG_PATH', undefined);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('the dashboard under NODALAI_HOME', () => {
  it('reads and merges the config.json of its own instance, never ~/.nodalai', async () => {
    mkdirSync(homeB, { recursive: true });
    writeFileSync(
      join(homeB, 'config.json'),
      JSON.stringify({ bind: 'loopback', ports: { web: 3100 } }),
    );
    const { NODALAI_CONFIG_PATH, mergeNodalaiConfig, readNodalaiConfig } =
      await import('../cli-config.ts');
    expect(NODALAI_CONFIG_PATH).toBe(join(homeB, 'config.json'));
    expect(readNodalaiConfig()).toEqual({ bind: 'loopback', ports: { web: 3100 } });

    await mergeNodalaiConfig(() => ({ bind: 'lan' }));
    expect(JSON.parse(readFileSync(join(homeB, 'config.json'), 'utf8'))).toEqual({
      bind: 'lan',
      ports: { web: 3100 },
    });
    expect(existsSync(join(user, '.nodalai'))).toBe(false);
  });

  // Review of #1251, pass 2: the dashboard wrote config.json back whole, from
  // an object read earlier, outside any lock, and could erase the database
  // password `up` had just written. It now writes through the one writer.
  it('writes through the config lock: a write held by another writer is refused by name, not made', async () => {
    mkdirSync(homeB, { recursive: true });
    const file = join(homeB, 'config.json');
    const before = JSON.stringify({ bind: 'loopback', postgresPassword: 'p'.repeat(32) });
    writeFileSync(file, before);
    // Another writer — this process, alive — holds the lock.
    writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, nonce: 'x'.repeat(32), since: 'now' }),
    );
    const { mergeNodalaiConfig, configWriteRefusal } = await import('../cli-config.ts');

    const err = await mergeNodalaiConfig(() => ({ bind: 'lan' })).then(
      () => null,
      (e: unknown) => e,
    );

    expect(configWriteRefusal(err)).toEqual({
      code: 'config_busy',
      message: expect.stringContaining(`${file}.lock`),
    });
    expect(readFileSync(file, 'utf8')).toBe(before);
  }, 20_000);

  it('changes only the fields it names, on the file as it is at the moment of the write', async () => {
    mkdirSync(homeB, { recursive: true });
    const file = join(homeB, 'config.json');
    writeFileSync(file, JSON.stringify({ bind: 'loopback', auth: { mode: 'local-trust' } }));
    const { mergeNodalaiConfig } = await import('../cli-config.ts');
    // Written by `up` after the settings page was loaded.
    writeFileSync(
      file,
      JSON.stringify({
        bind: 'loopback',
        auth: { mode: 'local-trust' },
        postgresPassword: 'p'.repeat(32),
      }),
    );

    await mergeNodalaiConfig((current) => ({
      auth: { ...(current['auth'] as object), mode: 'local-auth' },
    }));

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      bind: 'loopback',
      auth: { mode: 'local-auth' },
      postgresPassword: 'p'.repeat(32),
    });
  });

  it('reads the service logs of its own instance', async () => {
    const { serviceLogsDir, serviceLogPath } = await import('../service-logs.ts');
    expect(serviceLogsDir()).toBe(join(homeB, 'logs'));
    expect(serviceLogPath('runner', 'current')).toBe(join(homeB, 'logs', 'runner.log'));
  });
});
