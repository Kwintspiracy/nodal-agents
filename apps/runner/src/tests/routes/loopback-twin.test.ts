// loopback-twin.test.ts — the runner, as its launcher starts it, answers on
// BOTH loopback addresses, with the same door on each.
//
// The real app (`createApp`) listens on 127.0.0.1, as in the default mode, and
// holds the twin of its own port, derived from the PORT and BIND `parseEnv`
// read, as `main()` does. A request sent to [::1] must then meet exactly the door it
// meets on 127.0.0.1: refused without a proof, refused from a page, refused
// under a forged Host, served with the install's secret. And no other program
// can listen on [::1] at the runner's port.
//
// Needs an IPv6 loopback: on a machine without one the title says it is
// skipped, never in silence.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { devicePairings, entities, eq } from '@nodal-agents/db';
import { createToolRegistry } from '@nodal-agents/tools';
import { createEmbeddingClient } from '@nodal-agents/llm';
import { LocalTrustProvider } from '@nodal-agents/auth';
import { DEVICE_PROTOCOL_VERSION } from '@nodal-agents/shared';
import {
  LOOPBACK_TWIN_EXIT_CODES,
  probeLoopbackAddress,
  type HeldLoopbackTwin,
} from '@nodal-agents/shared/loopback-twin';
import { createApp } from '../../server.ts';
import { parseEnv, _resetEnvCache } from '../../env.ts';
import { holdRunnerLoopbackTwin } from '../../lib/loopback-twins.ts';
import type { RunnerDeps } from '../../deps.ts';

vi.setConfig({ testTimeout: 30_000 });

const V6 = (await probeLoopbackAddress('::1', 0)).state === 'free';
const skipped = V6 ? '' : ' [SKIPPED: this machine has no IPv6 loopback, nobody can listen on ::1]';

let db: TestDb;
beforeAll(async () => {
  ({ db } = await spinUpTestDb());
  const seed = await seedMinimal(db);
  await db
    .update(entities)
    .set({ rootAgentId: seed.agentId })
    .where(eq(entities.id, seed.entityId));
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  _resetEnvCache();
});

function makeDeps(): RunnerDeps {
  return {
    db: db as RunnerDeps['db'],
    llmClient: {} as RunnerDeps['llmClient'],
    embeddingClient: createEmbeddingClient({ provider: 'keyword' }),
    registry: createToolRegistry(),
    authProvider: new LocalTrustProvider(),
    close: async () => {},
  };
}

/** The runner as `up` starts it: its env, its twin, then its listener. */
async function startRunner(): Promise<{
  port: number;
  exits: number[];
  twin: HeldLoopbackTwin | null;
}> {
  // A port free on both addresses, the one the launcher would have chosen.
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  _resetEnvCache();
  const env = parseEnv({
    DATABASE_URL: 'test://local',
    WORKER_SECRET: 'test-secret',
    AUTH_MODE: 'local-trust',
    PORT: String(port),
    BIND: '127.0.0.1',
    APP_URL: `http://localhost:${port}`,
    NODE_ENV: 'test',
  });
  const exits: number[] = [];
  const twin = await holdRunnerLoopbackTwin(env, {
    exit: (code) => void exits.push(code),
    log: { warn: () => {}, error: () => {} },
  });
  if (twin) cleanups.push(() => twin.close());
  const app = createApp(makeDeps(), env);
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: env.PORT, hostname: env.BIND }, () => resolve(s));
  });
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { port, exits, twin };
}

interface Reply {
  status: number;
  json: unknown;
}

function send(
  address: string,
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: address,
        port,
        path,
        method: opts.method ?? 'GET',
        agent: false,
        headers: {
          host: `localhost:${port}`,
          ...(opts.body !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(opts.body)),
              }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () => {
          let json: unknown = text;
          try {
            json = JSON.parse(text);
          } catch {
            /* keep the text */
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

const SECRET = { authorization: 'Bearer test-secret' };

describe.skipIf(!V6)(
  `the runner holds [::1] at its port, with the same door${skipped} @cap:installer-et-demarrer/moteur`,
  () => {
    it('the same requests get the same answers on [::1] as on 127.0.0.1', async () => {
      const { port, exits } = await startRunner();
      expect(exits).toEqual([]);
      const cases: Array<{
        path: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }> = [
        { path: '/api/health' }, // no proof
        { path: '/api/health', headers: { authorization: 'Bearer not-the-secret' } },
        { path: '/api/health', headers: SECRET },
        { path: '/api/agent', method: 'POST', body: '{}' }, // no proof
        {
          path: '/api/agent',
          method: 'POST',
          body: '{}',
          headers: { origin: 'https://pages.example' },
        },
        {
          path: '/api/agent',
          method: 'POST',
          body: '{}',
          headers: { host: 'evil.test', ...SECRET },
        },
        { path: '/api/agent', method: 'POST', body: '{}', headers: SECRET }, // admitted: the route's 400
      ];
      const seen: Array<[number, number]> = [];
      for (const c of cases) {
        const direct = await send('127.0.0.1', port, c.path, c);
        const twin = await send('::1', port, c.path, c);
        expect(twin).toEqual(direct);
        seen.push([direct.status, twin.status]);
      }
      // Refused without a proof, refused from a page, refused under a forged
      // Host, served with the secret: on both addresses.
      expect(seen.map(([, t]) => t)).toEqual([401, 401, 200, 401, 403, 403, 400]);
    });

    it("no other program can listen on [::1] at the runner's port", async () => {
      const { port } = await startRunner();
      expect((await probeLoopbackAddress('::1', port)).state).toBe('in_use');
    });

    it('what reads the peer address sees this machine either way: a pairing through [::1] is from 127.0.0.1', async () => {
      // The one route that reads the socket's address (device pairing: the
      // address it shows the owner, and its per-address limit). Through the twin
      // it reads the loopback address the runner listens on: both are this
      // machine, and ::1 and 127.0.0.1 share one limit instead of two.
      const { port } = await startRunner();
      await db.delete(devicePairings);
      const reply = await send('::1', port, '/api/devices/pair', {
        method: 'POST',
        body: JSON.stringify({
          name: 'desk lamp',
          capabilities: ['speaker'],
          protocolVersion: DEVICE_PROTOCOL_VERSION,
        }),
      });
      expect(reply.status).toBe(201);
      const rows = await db.select().from(devicePairings);
      expect(rows.map((r) => r.requestedFrom)).toEqual(['127.0.0.1']);
    });
  },
);

describe('the runner holds the twin of its own port before it listens @cap:installer-et-demarrer/moteur', () => {
  // What this proves: the ORDER IN THE SOURCE of main(), where the hold is
  // awaited before serve() is called. The order on a real start (the first
  // IPv4 connection accepted after [::1] is held) is measured on a real stack
  // and recorded in the PR: main() needs a database to reach serve().
  it('main() source: holdRunnerLoopbackTwin(runnerEnv, …) is awaited before serve() is called', () => {
    const src = readFileSync(new URL('../../server.ts', import.meta.url), 'utf-8');
    const main = src.slice(src.indexOf('async function main()'));
    const twin = main.indexOf('holdRunnerLoopbackTwin(runnerEnv,');
    expect(twin).toBeGreaterThan(-1);
    expect(twin).toBeLessThan(main.indexOf('serve('));
  });

  it.skipIf(!V6)(
    `its twin address held by another program ends the boot with LOOPBACK_TWIN_IN_USE, naming it${skipped}`,
    async () => {
      const squatter = createServer();
      const port = await new Promise<number>((r) =>
        squatter.listen({ host: '::1', port: 0, ipv6Only: true }, () =>
          r((squatter.address() as AddressInfo).port),
        ),
      );
      cleanups.push(() => new Promise<void>((r) => squatter.close(() => r())));
      const exits: number[] = [];
      const errors: string[] = [];
      const twin = await holdRunnerLoopbackTwin(
        { PORT: port, BIND: '127.0.0.1' },
        {
          exit: (code) => void exits.push(code),
          log: {
            warn: () => {},
            error: (...a: unknown[]) => void errors.push(a.map(String).join(' ')),
          },
        },
      );
      expect(twin).toBeNull();
      expect(exits).toEqual([LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_IN_USE]);
      expect(errors).toEqual([`[loopback-twin] runner LOOPBACK_TWIN_IN_USE [::1]:${port}`]);
    },
  );

  it.skipIf(!V6)(`a twin lost after the start ends the runner${skipped}`, async () => {
    const { exits, twin } = await startRunner();
    await new Promise<void>((r) => twin?.server?.close(() => r()));
    expect(exits).toEqual([LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_LOST]);
  });
});

describe.skipIf(!V6)(
  `the twin lives and dies with the runner process${skipped} @cap:installer-et-demarrer/moteur`,
  () => {
    it('a runner process killed outright leaves nothing listening on [::1]', async () => {
      const port = await new Promise<number>((resolve) => {
        const s = createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as AddressInfo).port;
          s.close(() => resolve(p));
        });
      });
      const dir = mkdtempSync(join(tmpdir(), 'nodal-twin-proc-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const script = join(dir, 'hold.mts');
      const lib = new URL('../../lib/loopback-twins.ts', import.meta.url).href;
      writeFileSync(
        script,
        `import { holdRunnerLoopbackTwin } from ${JSON.stringify(lib)};\n` +
          `await holdRunnerLoopbackTwin({ PORT: ${port}, BIND: '127.0.0.1' }, ` +
          `{ exit: (c) => process.exit(c), log: { warn: (m) => console.log(m), error: (m) => console.log(m) } });\n` +
          `setInterval(() => {}, 1000);\n`,
      );
      const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
      const child = spawn(process.execPath, ['--import', tsx, script], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      });
      const line = await new Promise<string>((resolve, reject) => {
        let out = '';
        let err = '';
        child.stderr.on('data', (c: Buffer) => (err += c.toString()));
        child.stdout.on('data', (c: Buffer) => {
          out += c.toString();
          if (out.includes('\n')) resolve(out.trim());
        });
        child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}${err}`)));
      });
      expect(line).toBe(
        `[loopback-twin] runner LOOPBACK_TWIN_HELD [::1]:${port} -> 127.0.0.1:${port}`,
      );
      expect((await probeLoopbackAddress('::1', port)).state).toBe('in_use');

      child.kill('SIGKILL');
      await exited;
      expect((await probeLoopbackAddress('::1', port)).state).toBe('free');
    });
  },
);
