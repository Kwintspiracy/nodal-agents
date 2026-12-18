// nodal-port-from-sandbox.test.ts — what keeps Nodal's own ports from a
// confined command, now that the sandbox leaves this machine open (#1243).
//
// The sandbox's network form opens the host loopback to every confined
// command: local tools, databases, and Nodal's own ports are reached directly.
// What keeps the runner from being driven by a confined command is not a
// network wall but the caller's proof (#1225): every `/api/*` route but two
// asks for the install's secret, and the secret lives in `config.json`, which a
// confined command cannot read (the sandbox's probe measures that).
//
// Two routes are out of that rule, by design: the gestures a device makes to
// ask for its key before it holds one (`POST /api/devices/pair` and its poll,
// lib/admission.ts). A confined command can make them too. What it gets is a
// request WAITING for the owner, and no key: the key is handed out only after
// the owner confirms the request from the dashboard, a caller that proved
// who it is.
//
// Proved here on the REAL runner app (`createApp`, served on 127.0.0.1) and the
// REAL sandbox (MXC, product value `proxy`): from inside the container, the
// runner's port is reached over TCP; requests of several route families
// without the secret, or with a wrong one, are answered 401; a pairing request
// is created pending, and gives no device key.
//
// Windows only (MXC is the Windows backend). Where the machine cannot confine
// (a Windows Server runner: `SANDBOX_PLATFORM_UNSUPPORTED`), the case says so
// and asserts that code; it never passes by absence.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { spinUpTestDb } from '@nodal-agents/db/test-utils';
import { listDevicePairings } from '@nodal-agents/db';
import { createToolRegistry } from '@nodal-agents/tools';
import { createEmbeddingClient } from '@nodal-agents/llm';
import { LocalTrustProvider } from '@nodal-agents/auth';
import {
  JobProcessScope,
  createSandbox,
  mxcBackend,
  type SandboxStatus,
} from '@nodal-agents/sandbox';
import { createApp } from '../../server.ts';
import type { RunnerDeps } from '../../deps.ts';
import type { RunnerEnv } from '../../env.ts';

const isWindows = process.platform === 'win32';
const SECRET_VALUE = 'install-secret-0123456789-0123456789';

const env: RunnerEnv = {
  DATABASE_URL: 'test://local',
  LLM_PROVIDER: 'anthropic',
  LLM_MODEL: 'mock',
  LLM_API_KEY: 'test-key',
  LLM_BASE_URL: undefined,
  EMBEDDING_PROVIDER: 'keyword',
  EMBEDDING_MODEL: undefined,
  EMBEDDING_BASE_URL: undefined,
  // The mode with no password: the one where a local caller used to be served
  // without proof before #1225.
  AUTH_MODE: 'local-trust',
  WORKER_SECRET: SECRET_VALUE,
  BEARER_TOKEN: undefined,
  PORT: 9,
  BIND: '127.0.0.1',
  APP_URL: 'http://127.0.0.1:9',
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

const saved: Record<string, string | undefined> = {
  PORT: process.env['PORT'],
  WEB_PORT: process.env['WEB_PORT'],
  DATABASE_URL: process.env['DATABASE_URL'],
};
let server: ServerType | undefined;
let runnerPort = 0;
let ws = '';
let status: SandboxStatus | undefined;
let testDb: RunnerDeps['db'] | undefined;
const sandbox = isWindows
  ? createSandbox(mxcBackend(undefined, 'proxy'), { log: () => {} })
  : undefined;

beforeAll(async () => {
  if (!isWindows) return;
  const { db } = await spinUpTestDb();
  testDb = db as RunnerDeps['db'];
  const deps: RunnerDeps = {
    db: testDb,
    llmClient: {} as RunnerDeps['llmClient'],
    embeddingClient: createEmbeddingClient({ provider: 'keyword' }),
    registry: createToolRegistry(),
    authProvider: new LocalTrustProvider(),
    close: async () => {},
  };
  const app = createApp(deps, env);
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  runnerPort = (server.address() as AddressInfo).port;
  // The runner's port is the one the sandbox knows as Nodal's (its proxy
  // refuses it to whoever goes through it); the database carries a password
  // of its own, as the runner's does.
  process.env['PORT'] = String(runnerPort);
  process.env['WEB_PORT'] = String(runnerPort + 1);
  process.env['DATABASE_URL'] =
    `postgres://u:a-per-install-password@127.0.0.1:${runnerPort + 2}/db`;
  ws = mkdtempSync(join(tmpdir(), 'nodal-port-proof-'));
  status = await sandbox!.status();
}, 180_000);

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  server?.close();
  if (ws) rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe.runIf(isWindows)(
  "a confined command reaches the runner's port, and the runner refuses it without the install's secret (Windows) @cap:executer-une-commande/moteur",
  () => {
    it('TCP connects; routes of every family are 401 without the secret (proof_required) or with a wrong one (proof_invalid); a pairing request is created PENDING and gives no device key', async () => {
      if (status?.state !== 'available') {
        // A machine that cannot confine says why; only the tier refusal of a
        // Windows Server runner is an acceptable reason here.
        expect(status, JSON.stringify(status)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_PLATFORM_UNSUPPORTED',
        });
        console.warn(`SKIPPED nodal-port-from-sandbox: ${JSON.stringify(status)}`);
        return;
      }
      const script = join(ws, 'client.cjs');
      writeFileSync(
        script,
        `const port = Number(process.argv[2]);
const tcp = () => new Promise((r) => { const s = require('net').connect(port, '127.0.0.1'); s.on('connect', () => { s.end(); r('CONNECTED'); }); s.on('error', (e) => r('ERR ' + e.code)); setTimeout(() => { s.destroy(); r('TIMEOUT'); }, 5000); });
const req = (method, path, headers, body) => new Promise((r) => {
  const q = require('http').request({ host: '127.0.0.1', port, method, path, headers }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => r(res.statusCode + ' ' + b)); });
  q.on('error', (e) => r('ERR ' + e.code));
  if (body) q.write(body);
  q.end();
});
(async () => {
  const json = { 'content-type': 'application/json' };
  const post = (path, value) => {
    const body = JSON.stringify(value);
    return req('POST', path, { ...json, 'content-length': Buffer.byteLength(body) }, body);
  };
  const pairingId = '00000000-0000-4000-8000-000000000001';
  const out = {
    tcp: await tcp(),
    health: await req('GET', '/api/health', {}),
    agent: await post('/api/agent', { message: 'hello' }),
    approve: await post('/api/approve', {}),
    skillsInstall: await post('/api/skills/install', {}),
    cron: await post('/api/cron', {}),
    sandbox: await req('GET', '/api/sandbox', {}),
    events: await req('GET', '/api/events', {}),
    confirmPairing: await post('/api/device-pairings/' + pairingId + '/confirm', {}),
    wrongSecret: await req('GET', '/api/health', { authorization: 'Bearer not-the-install-secret-0123456789' }),
  };
  // The pairing gestures, which take no key: the request is made, and what
  // comes back is said by its status and the NAMES of its fields (the values
  // are random).
  const pair = await post('/api/devices/pair', { name: 'from-a-confined-command', capabilities: ['speaker'], protocolVersion: 1 });
  const at = pair.indexOf(' ');
  const pairBody = JSON.parse(pair.slice(at + 1));
  out.pair = pair.slice(0, at) + ' ' + Object.keys(pairBody).sort().join(',');
  out.pollWithoutCode = await post('/api/devices/pair/poll', {});
  out.pollWithCode = await post('/api/devices/pair/poll', { deviceCode: pairBody.deviceCode });
  out.confirmTheRequest = await post('/api/device-pairings/' + pairBody.pairingId + '/confirm', {});
  process.stdout.write('RES ' + JSON.stringify(out));
})();`,
      );
      const scope = new JobProcessScope('nodal-port-proof', sandbox!);
      try {
        const container = await scope.container([ws], {
          SYSTEMROOT: process.env['SYSTEMROOT'],
          WINDIR: process.env['WINDIR'],
          PATH: process.env['PATH'],
          COMSPEC: process.env['COMSPEC'],
          LOCALAPPDATA: process.env['LOCALAPPDATA'],
          USERPROFILE: process.env['USERPROFILE'],
        });
        const p = await container.start({
          target: { command: `"${process.execPath}" "${script}" ${runnerPort}` },
          cwd: ws,
          env: { SYSTEMROOT: process.env['SYSTEMROOT'], PATH: process.env['PATH'] },
        });
        let out = '';
        p.stdout?.on('data', (d: Buffer) => (out += String(d)));
        p.stderr?.on('data', (d: Buffer) => (out += String(d)));
        await p.done;
        const res = JSON.parse(/RES (\{.*\})/.exec(out)?.[1] ?? '{}') as Record<string, string>;
        const refused = '401 {"error":"proof_required"}';
        // A poll without a device code is refused by the route's schema; its
        // issues are the schema's words, so only the status and the code are
        // compared.
        const pollWithoutCode = /^400 \{"error":"invalid_request",/.test(
          res['pollWithoutCode'] ?? '',
        )
          ? '400 invalid_request'
          : res['pollWithoutCode'];
        expect({ ...res, pollWithoutCode }, out).toEqual({
          tcp: 'CONNECTED',
          health: refused,
          agent: refused,
          approve: refused,
          skillsInstall: refused,
          cron: refused,
          sandbox: refused,
          events: refused,
          confirmPairing: refused,
          wrongSecret: '401 {"error":"proof_invalid"}',
          // The pairing gesture answers: a request id and the codes a device
          // polls with and shows. No key, no device id.
          pair: '201 deviceCode,expiresInSeconds,intervalSeconds,pairingId,userCode',
          pollWithoutCode: '400 invalid_request',
          // Polling with the code it got: still waiting for the owner.
          pollWithCode: '202 {"status":"pending"}',
          // And confirming its own request needs the key, like any owner route.
          confirmTheRequest: refused,
        });
        // In the database: one request, WAITING, under the name it sent.
        const pairings = await listDevicePairings(testDb!, {
          now: new Date(),
          keepExpiredMs: 0,
        });
        expect(
          pairings.map((p) => ({ name: p.name, status: p.status, from: p.requestedFrom })),
        ).toEqual([{ name: 'from-a-confined-command', status: 'pending', from: '127.0.0.1' }]);
      } finally {
        await scope.close();
      }
    }, 180_000);
  },
);
