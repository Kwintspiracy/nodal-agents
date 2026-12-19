// instrumentation.test.ts — the dashboard holds the other loopback address of
// its own port, through Next's `register()` (src/instrumentation.ts).
//
// The real `register()` is called the way Next calls it in the Node runtime,
// with the PORT Next sets and the HOSTNAME the launcher sets, next to a real
// server on 127.0.0.1: [::1] must then answer like 127.0.0.1, be closed to
// another program, and a squatter there must end the process with the code the
// launcher reads. In the edge runtime it does nothing at all.
//
// Its first step, the Nodal folder and the master key (instrumentation-node.ts),
// is doubled here: it opens the folder and the database, and has its own
// tests (master-key-at-start.test.ts). What is proved here is that it runs
// first, once, with the process's exit and log, and not in the edge runtime.
//
// This test proves the hook. That Next calls it on the three real launches
// (`next dev`, `next start`, the standalone `server.js`), before the first
// request is answered, with its first step passing on a Nodal folder and a
// database of its own, is run by
// apps/cli/src/tests/loopback-twin-first-answer.real.test.ts.

import { createServer, request, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOPBACK_TWIN_EXIT_CODES, probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';
import { register } from '../instrumentation';

// What the first step was given, and what was held when it ran.
const started = vi.hoisted(() => [] as Array<{ exit: unknown; log: unknown; warned: number }>);
vi.mock('../instrumentation-node', () => ({
  startDashboard: vi.fn(async (deps: { exit: unknown; log: unknown }) => {
    started.push({ ...deps, warned: warnings.length });
  }),
}));
// The twin's lines, as `registerAs` collects them, so that the first step can
// see whether the twin was held before it.
const warnings = vi.hoisted(() => [] as string[]);

// Skipped only where nobody can listen on ::1 (the probe's `absent`), with the
// system's answer in the title; any other refusal runs the cases, and fails.
const V6_PROBE = await probeLoopbackAddress('::1', 0);
const V6 = V6_PROBE.state !== 'absent';
const skipped = V6
  ? ''
  : ` [SKIPPED: this machine has no IPv6 loopback, nobody can listen on ::1 (${'code' in V6_PROBE ? V6_PROBE.code : ''})]`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  started.splice(0);
  warnings.splice(0);
});

/** The dashboard's own listener, on 127.0.0.1 as `-H 127.0.0.1` makes it. */
async function dashboard(): Promise<number> {
  const server: Server = createServer((req, res) => {
    res.writeHead(req.headers.authorization === 'Bearer s' ? 200 : 401);
    res.end(`host=${req.headers.host}`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  return (server.address() as AddressInfo).port;
}

function get(host: string, port: number, auth?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const q = request(
      {
        host,
        port,
        agent: false,
        headers: { host: `localhost:${port}`, ...(auth ? { authorization: auth } : {}) },
      },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve(`${res.statusCode} ${body}`));
      },
    );
    q.on('error', reject);
    q.end();
  });
}

/** `register()` as Next calls it in a server process, its exit and log watched. */
async function registerAs(
  env: Record<string, string>,
): Promise<{ exits: number[]; logs: string[] }> {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const exits: number[] = [];
  const logs: string[] = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code ?? 0);
  }) as typeof process.exit);
  vi.spyOn(console, 'warn').mockImplementation((m: unknown) => {
    logs.push(String(m));
    warnings.push(String(m));
  });
  vi.spyOn(console, 'error').mockImplementation((m: unknown) => void logs.push(String(m)));
  await register();
  return { exits, logs };
}

/** Releases what `register()` held, so the next case starts from nothing. */
async function release(port: number): Promise<void> {
  const { holdOwnLoopbackTwin } = await import('@nodal-agents/shared/loopback-twin');
  const twin = await holdOwnLoopbackTwin(
    { name: 'web', port, bind: '127.0.0.1' },
    { exit: () => {}, log: { warn: () => {}, error: () => {} } },
  );
  await twin?.close();
}

describe.skipIf(!V6)(
  `the dashboard holds [::1] of its own port${skipped} @cap:installer-et-demarrer/moteur`,
  () => {
    it('Node runtime, HOSTNAME 127.0.0.1: [::1] answers like 127.0.0.1 and is closed to others', async () => {
      const port = await dashboard();
      const { exits, logs } = await registerAs({
        NEXT_RUNTIME: 'nodejs',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
      });
      cleanups.push(() => release(port));
      // The Nodal folder and the master key first, once, before the twin.
      expect(started).toEqual([{ exit: expect.any(Function), log: console, warned: 0 }]);
      expect(exits).toEqual([]);
      expect(logs).toEqual([
        `[loopback-twin] web LOOPBACK_TWIN_HELD [::1]:${port} -> 127.0.0.1:${port}`,
      ]);
      expect(await get('::1', port)).toBe(await get('127.0.0.1', port));
      expect(await get('::1', port, 'Bearer s')).toBe(`200 host=localhost:${port}`);
      expect((await probeLoopbackAddress('::1', port)).state).toBe('in_use');
    });

    it('another program on [::1]: the dashboard exits LOOPBACK_TWIN_IN_USE', async () => {
      const port = await dashboard();
      const squatter = createNetServer();
      await new Promise<void>((r) => squatter.listen({ host: '::1', port, ipv6Only: true }, r));
      cleanups.push(() => new Promise<void>((r) => squatter.close(() => r())));
      const { exits, logs } = await registerAs({
        NEXT_RUNTIME: 'nodejs',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
      });
      expect(exits).toEqual([LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_IN_USE]);
      expect(logs).toEqual([`[loopback-twin] web LOOPBACK_TWIN_IN_USE [::1]:${port}`]);
    });
  },
);

describe('the dashboard in a runtime with no sockets @cap:installer-et-demarrer/moteur', () => {
  it('edge runtime: nothing is held, nothing is said', async () => {
    const { exits, logs } = await registerAs({
      NEXT_RUNTIME: 'edge',
      PORT: '3000',
      HOSTNAME: '127.0.0.1',
    });
    expect(exits).toEqual([]);
    expect(logs).toEqual([]);
    expect(started).toEqual([]);
  });
});
