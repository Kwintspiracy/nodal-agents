// spawn-env.test.ts — what the runner and the web actually receive as
// environment (#454, Codex review pass 3).
//
// When the installed version could not be read, NODAL_VERSION was left out of
// the env the launcher built — but the children are spawned with the
// launcher's own environment underneath, so a NODAL_VERSION inherited from
// the shell survived and announced a stale version. A removal is now EXPLICIT
// in the env, and the spawn honours it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { tmp, execaCalls } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  return {
    tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-spawn-env-')),
    execaCalls: [] as Array<{
      env?: Record<string, string>;
      extendEnv?: boolean;
      bin?: string;
      args?: string[];
    }>,
  };
});

vi.mock('execa', () => ({
  execa: (
    bin: string,
    args: string[],
    opts: { env?: Record<string, string>; extendEnv?: boolean },
  ) => {
    execaCalls.push({ ...opts, bin, args });
    return { pid: 4242, unref: () => {}, stdout: null, stderr: null };
  },
}));

vi.mock('../lib/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/config.ts')>();
  return { ...actual, LOG_DIR: tmp };
});

const version = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('../lib/version.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/version.ts')>();
  return { ...actual, readInstalledVersion: () => version.value };
});

import { buildEnvForRunner, buildEnvForWeb } from '../lib/env.ts';
import { spawnRunner, spawnWeb } from '../lib/processes.ts';
import { OUTLIVING_ARG_ENV_PREFIX, OUTLIVING_FILE_ENV } from '../lib/outliving.ts';
import type { Config } from '../lib/config.ts';

const CONFIG: Config = {
  llm: { provider: 'ollama', baseURL: 'http://localhost:11434', model: 'llama3.2' },
  ports: { web: 3000, runner: 3001, postgres: 25432 },
  workerSecret: 'a'.repeat(32),
  authSecret: Buffer.alloc(32, 0x7a).toString('base64'),
  bind: 'loopback',
};
const DB = 'postgresql://nodalai:nodalai@localhost:25432/nodalai';
const inherited = process.env['NODAL_VERSION'];

beforeEach(() => {
  execaCalls.length = 0;
  process.env['NODAL_VERSION'] = '0.8.0-stale';
});
afterEach(() => {
  if (inherited === undefined) delete process.env['NODAL_VERSION'];
  else process.env['NODAL_VERSION'] = inherited;
});

describe('the env a spawned service receives (#454)', () => {
  it('read failed + NODAL_VERSION inherited: neither the runner nor the web receives it', () => {
    version.value = null;
    spawnRunner(buildEnvForRunner(CONFIG, DB));
    spawnWeb(buildEnvForWeb(CONFIG, DB));
    expect(execaCalls).toHaveLength(2);
    for (const call of execaCalls) {
      expect(call.extendEnv).toBe(false);
      expect(call.env && 'NODAL_VERSION' in call.env).toBe(false);
      // The rest of the launcher's environment still reaches the child.
      expect(call.env?.['PATH'] ?? call.env?.['Path']).toBeTruthy();
    }
  });

  it('read succeeded: both receive the installed version, not the inherited one', () => {
    version.value = '0.9.4';
    spawnRunner(buildEnvForRunner(CONFIG, DB));
    spawnWeb(buildEnvForWeb(CONFIG, DB));
    for (const call of execaCalls) expect(call.env?.['NODAL_VERSION']).toBe('0.9.4');
  });
});

describe('the address the dashboard is TOLD to listen on, in every launch form @cap:installer-et-demarrer/moteur', () => {
  // The published package runs Next's standalone server, which reads HOSTNAME.
  // `next dev` and `next start` ignore HOSTNAME and listen on every address of
  // both families unless told with -H: the dashboard of a repository start then
  // answered on ::1 and on the network whatever `bind` said.
  //
  // What this proves: the launch line and the env the CLI hands to Next
  // (`execa` is a fake here). NOT where the real server listens: that is run
  // on the three real launches by
  // apps/web/src/tests/loopback-twin-first-answer.real.test.ts (CI e2e job).
  for (const bind of ['loopback', 'lan'] as const) {
    for (const dev of [true, false]) {
      it(`${bind}, ${dev ? 'next dev' : 'next start'}: launched with -H and HOSTNAME set to the bind address`, () => {
        const env = buildEnvForWeb({ ...CONFIG, bind }, DB);
        spawnWeb(env, { dev });
        const call = execaCalls.at(-1);
        const expected = bind === 'loopback' ? '127.0.0.1' : '0.0.0.0';
        expect(call?.env?.['HOSTNAME']).toBe(expected);
        expect(call?.args).toEqual([dev ? 'dev' : 'start', '-H', expected]);
      });
    }
  }
});

describe('a detached service is started by startOutliving (#1274) @cap:installer-et-demarrer/moteur', () => {
  it('runner and web: the same environment, through the launch startOutliving builds on this platform', () => {
    version.value = '0.9.4';
    spawnRunner(buildEnvForRunner(CONFIG, DB), { detach: true });
    spawnWeb(buildEnvForWeb(CONFIG, DB), { detach: true, dev: true });
    expect(execaCalls).toHaveLength(2);
    for (const call of execaCalls) {
      expect(call.extendEnv).toBe(false);
      expect(call.env?.['NODAL_VERSION']).toBe('0.9.4');
    }
    const [runner, web] = execaCalls;
    if (process.platform === 'win32') {
      // cmd.exe, with the program and its arguments in the environment.
      for (const call of execaCalls) expect(call.bin).toMatch(/cmd\.exe$/i);
      expect(runner?.env?.[OUTLIVING_FILE_ENV]).toMatch(/tsx\.CMD$/);
      expect(runner?.env?.[`${OUTLIVING_ARG_ENV_PREFIX}1`]).toBe('src/server.ts');
      expect(web?.env?.[OUTLIVING_FILE_ENV]).toMatch(/next\.CMD$/);
      expect([1, 2, 3].map((i) => web?.env?.[`${OUTLIVING_ARG_ENV_PREFIX}${i}`])).toEqual([
        'dev',
        '-H',
        '127.0.0.1',
      ]);
    } else {
      expect(runner?.args).toEqual(['src/server.ts']);
      expect(web?.args).toEqual(['dev', '-H', '127.0.0.1']);
    }
  });
});
