// service-log.test.ts — a service's log is written by Nodal only BEFORE the
// service starts, synchronously (`openServiceLog`): on Windows the cmd.exe
// that redirects a detached service's output holds the log against other
// writers, and an open made after the start failed with EBUSY and crashed
// `up` (#1274, measured on CI Windows). A log that cannot be opened stops the
// spawn with its reason, and a foreground start's log stream has an error
// handler.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { tmp, atSpawn } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  return {
    tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-service-log-')),
    // What each log held at the moment a program was started.
    atSpawn: [] as { log: string; content: string }[],
  };
});

vi.mock('execa', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  return {
    execa: () => {
      for (const name of ['runner.log', 'web.log']) {
        const log = path.join(tmp, name);
        atSpawn.push({
          log: name,
          content: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
        });
      }
      return { pid: 4242, unref: () => {}, stdout: null, stderr: null };
    },
  };
});

vi.mock('../lib/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/config.ts')>();
  return { ...actual, LOG_DIR: tmp };
});

import { mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildEnvForRunner, buildEnvForWeb } from '../lib/env.ts';
import { serviceLogStream, spawnRunner, spawnWeb } from '../lib/processes.ts';
import type { Config } from '../lib/config.ts';

const CONFIG: Config = {
  llm: { provider: 'ollama', baseURL: 'http://localhost:11434', model: 'llama3.2' },
  ports: { web: 3000, runner: 3001, postgres: 25432 },
  workerSecret: 'a'.repeat(32),
  authSecret: Buffer.alloc(32, 0x7a).toString('base64'),
  bind: 'loopback',
};
const DB = 'postgresql://nodalai:nodalai@localhost:25432/nodalai';

beforeEach(() => {
  atSpawn.length = 0;
  for (const name of ['runner.log', 'web.log'])
    rmSync(join(tmp, name), { recursive: true, force: true });
});

const services = [
  {
    name: 'runner',
    log: 'runner.log',
    header: '--- spawnRunner ',
    spawn: (detach: boolean) => spawnRunner(buildEnvForRunner(CONFIG, DB), { detach }),
  },
  {
    name: 'web',
    log: 'web.log',
    header: '--- spawnWeb ',
    spawn: (detach: boolean) => spawnWeb(buildEnvForWeb(CONFIG, DB), { detach }),
  },
] as const;

describe("a service's log is written before the service starts @cap:installer-et-demarrer/moteur", () => {
  for (const s of services) {
    for (const detach of [true, false]) {
      it(`${s.name}, ${detach ? 'detached' : 'foreground'}: the header is in the log when the program is started`, async () => {
        s.spawn(detach);
        const seen = atSpawn.find((a) => a.log === s.log);
        expect(seen?.content).toContain(s.header);
        // Nothing of this start is written after it: the file holds the one header.
        await new Promise((r) => setTimeout(r, 50));
        const content = readFileSync(join(tmp, s.log), 'utf8');
        expect(content.split(s.header)).toHaveLength(2);
        expect(content).toBe(seen?.content);
      });
    }

    it(`${s.name}: a log that cannot be opened stops the spawn with its reason, nothing started`, () => {
      mkdirSync(join(tmp, s.log));
      expect(() => s.spawn(true)).toThrow(
        /^SERVICE_LOG_UNAVAILABLE: .*runner\.log|^SERVICE_LOG_UNAVAILABLE: .*web\.log/,
      );
      expect(atSpawn).toEqual([]);
    });
  }

  it('a write to a foreground log that fails later is said on stderr, never thrown', () => {
    const file = join(tmp, 'runner.log');
    const fd = openSync(file, 'a');
    const stream = serviceLogStream(file, fd);
    const said: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      said.push(String(chunk));
      return true;
    });
    try {
      expect(() => stream.emit('error', new Error('no space left on device'))).not.toThrow();
    } finally {
      write.mockRestore();
      // The stream owns the descriptor and closes it.
      stream.destroy();
    }
    expect(said).toEqual([`SERVICE_LOG_WRITE_FAILED ${file}: no space left on device\n`]);
  });
});
