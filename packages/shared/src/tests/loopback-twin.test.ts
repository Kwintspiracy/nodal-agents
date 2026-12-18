// loopback-twin.test.ts — Nodal holds both loopback addresses of the ports it
// serves. Proved on REAL sockets: a server listens on 127.0.0.1 only, as
// Nodal's servers do, and a request sent to [::1] must reach it, with the same
// answer, the same refusal, a stream that keeps flowing, a WebSocket, a large
// upload; and while the twin holds [::1], no other program can listen there.
//
// The cases that need an IPv6 loopback say so in their title when the machine
// running the suite has none: they are skipped in the open, never in silence.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
} from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addressStateOf,
  formatLoopbackAddress,
  holdLoopbackTwins,
  LoopbackTwinError,
  loopbackTwinOf,
  parseLoopbackTwins,
  probeLoopbackAddress,
  type LoopbackTwins,
  type LoopbackTwinSpec,
} from '../loopback-twin';

const V6 = (await probeLoopbackAddress('::1', 0)).state === 'free';
const needsV6 = V6 ? '' : ' [SKIPPED: this machine has no IPv6 loopback, nobody can listen on ::1]';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function closeServer(s: Server | NetServer): Promise<void> {
  return new Promise((r) => {
    if (!s.listening) return r();
    s.close(() => r());
    if ('closeAllConnections' in s) s.closeAllConnections();
  });
}

/** A server listening on 127.0.0.1 only, like Nodal's in the default mode. */
async function nodalLikeServer(handler: Parameters<typeof createServer>[1]): Promise<{
  server: Server;
  port: number;
}> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => closeServer(server));
  return { server, port: (server.address() as AddressInfo).port };
}

async function hold(
  specs: LoopbackTwinSpec[],
  lost: LoopbackTwinSpec[] = [],
): Promise<LoopbackTwins> {
  const twins = await holdLoopbackTwins(specs, { onLost: (spec) => lost.push(spec) });
  cleanups.push(() => twins.close());
  return twins;
}

const twinOf = (port: number): LoopbackTwinSpec => ({ port, listen: '::1', target: '127.0.0.1' });

/** Can ANOTHER program listen on host:port? Listens, and releases at once. */
async function anotherProgramCanListen(host: string, port: number): Promise<string> {
  const s = createNetServer();
  return new Promise((resolve) => {
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    s.listen({ host, port, ipv6Only: true }, () => s.close(() => resolve('listening')));
  });
}

interface Reply {
  status: number;
  body: string;
}

/** One HTTP request to host:port, with the Host header a browser would send. */
function send(
  host: string,
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/',
        headers: { host: `localhost:${port}`, ...opts.headers },
        agent: false,
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** A door like the runner's: no proof, refused; the secret, served. Echoes what it got. */
function door(req: IncomingMessage, res: import('node:http').ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const proved = req.headers['authorization'] === 'Bearer the-secret';
    const origin = req.headers['origin'];
    const status = origin !== undefined ? 403 : proved ? 200 : 401;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status,
        method: req.method,
        url: req.url,
        host: req.headers.host,
        origin: origin ?? null,
        bodySha256: createHash('sha256').update(Buffer.concat(chunks)).digest('hex'),
      }),
    );
  });
}

describe('loopback twin @cap:installer-et-demarrer/moteur', () => {
  describe('what a listen refusal says about the address', () => {
    it('in use, absent (no IPv6) and any other refusal are three different facts', () => {
      expect(addressStateOf('EADDRINUSE')).toEqual({ state: 'in_use' });
      expect(addressStateOf('EADDRNOTAVAIL')).toEqual({ state: 'absent', code: 'EADDRNOTAVAIL' });
      expect(addressStateOf('EAFNOSUPPORT')).toEqual({ state: 'absent', code: 'EAFNOSUPPORT' });
      expect(addressStateOf('EACCES')).toEqual({ state: 'unavailable', code: 'EACCES' });
      expect(addressStateOf(undefined)).toEqual({ state: 'unavailable', code: 'UNKNOWN' });
    });
  });

  describe('the twin of a bind', () => {
    it('every IPv4 bind Nodal uses gets ::1, relayed to 127.0.0.1; never a wildcard', () => {
      for (const bind of ['127.0.0.1', '0.0.0.0']) {
        expect(loopbackTwinOf(bind)).toEqual({ listen: '::1', target: '127.0.0.1' });
      }
      expect(loopbackTwinOf('::1')).toEqual({ listen: '127.0.0.1', target: '::1' });
    });

    it('a bind that answers on both loopbacks, or on neither, needs no twin', () => {
      expect(loopbackTwinOf('::')).toBeNull();
      expect(loopbackTwinOf('192.168.1.20')).toBeNull();
    });

    it('a twin listens on a loopback address only: a wildcard or a doubled address is refused', () => {
      expect(parseLoopbackTwins(undefined)).toEqual([]);
      expect(parseLoopbackTwins(JSON.stringify([twinOf(3000)]))).toEqual([twinOf(3000)]);
      for (const bad of [
        [{ port: 3000, listen: '::', target: '127.0.0.1' }],
        [{ port: 3000, listen: '0.0.0.0', target: '127.0.0.1' }],
        [{ port: 3000, listen: '127.0.0.1', target: '127.0.0.1' }],
        [{ port: 0, listen: '::1', target: '127.0.0.1' }],
      ]) {
        expect(() => parseLoopbackTwins(JSON.stringify(bad))).toThrow();
      }
      expect(() => parseLoopbackTwins('not json')).toThrow(/not JSON/);
    });

    it('addresses are written the way a URL writes them', () => {
      expect(formatLoopbackAddress('::1', 3000)).toBe('[::1]:3000');
      expect(formatLoopbackAddress('127.0.0.1', 3001)).toBe('127.0.0.1:3001');
    });
  });

  describe.skipIf(!V6)(`on real sockets${needsV6}`, () => {
    it("before the twin, [::1] is nobody's: Nodal does not answer there, and another program can listen", async () => {
      const { port } = await nodalLikeServer(door);
      await expect(send('::1', port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      expect(await anotherProgramCanListen('::1', port)).toBe('listening');
    });

    it('through [::1], the same request gets the same answer and the same refusals as through 127.0.0.1', async () => {
      const { port } = await nodalLikeServer(door);
      await hold([twinOf(port)]);
      const cases: Array<{
        method?: string;
        path?: string;
        headers: Record<string, string>;
        body?: Buffer;
      }> = [
        { headers: {} }, // no proof: refused
        { headers: { authorization: 'Bearer wrong' } }, // a wrong proof: refused
        { headers: { authorization: 'Bearer the-secret' } }, // the proof: served
        { headers: { authorization: 'Bearer the-secret', origin: 'http://evil.example' } },
        {
          method: 'POST',
          path: '/api/x?y=1',
          headers: { authorization: 'Bearer the-secret', 'content-type': 'application/json' },
          body: Buffer.from('{"a":1}'),
        },
      ];
      for (const c of cases) {
        const direct = await send('127.0.0.1', port, c);
        const twin = await send('::1', port, c);
        expect(twin).toEqual(direct);
      }
      expect((await send('::1', port)).status).toBe(401);
      expect((await send('::1', port, cases[2])).status).toBe(200);
      // The Host the browser sent reaches the server unchanged.
      expect(JSON.parse((await send('::1', port)).body).host).toBe(`localhost:${port}`);
    });

    it('while the twin holds [::1], no other program can listen there', async () => {
      const { port } = await nodalLikeServer(door);
      await hold([twinOf(port)]);
      expect(await anotherProgramCanListen('::1', port)).toBe('EADDRINUSE');
      expect((await probeLoopbackAddress('::1', port)).state).toBe('in_use');
    });

    it('a stream keeps flowing through the twin: each event arrives while the server is still sending', async () => {
      let ended = 0;
      const { port } = await nodalLikeServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let n = 0;
        const tick = setInterval(() => {
          res.write(`data: ${n}\n\n`);
          n += 1;
          if (n === 5) {
            clearInterval(tick);
            ended = Date.now();
            res.end();
          }
        }, 80);
      });
      await hold([twinOf(port)]);
      const arrivals: Array<{ at: number; text: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const req = request({ host: '::1', port, path: '/events', agent: false }, (res) => {
          res.on('data', (c: Buffer) => arrivals.push({ at: Date.now(), text: c.toString() }));
          res.on('end', () => resolve());
        });
        req.on('error', reject);
        req.end();
      });
      expect(arrivals.map((a) => a.text).join('')).toBe(
        [0, 1, 2, 3, 4].map((n) => `data: ${n}\n\n`).join(''),
      );
      // Not buffered until the end: the first event was read well before the last was sent.
      expect(ended - (arrivals[0]?.at ?? ended)).toBeGreaterThanOrEqual(200);
    });

    it('a large upload arrives whole', async () => {
      const { port } = await nodalLikeServer(door);
      await hold([twinOf(port)]);
      const body = randomBytes(8 * 1024 * 1024);
      const reply = await send('::1', port, {
        method: 'POST',
        headers: { authorization: 'Bearer the-secret', 'content-type': 'application/octet-stream' },
        body,
      });
      expect(JSON.parse(reply.body).bodySha256).toBe(
        createHash('sha256').update(body).digest('hex'),
      );
    });

    it('a WebSocket opens through the twin and carries messages both ways', async () => {
      const { server, port } = await nodalLikeServer((_q, r) => r.end());
      acceptWebSockets(server);
      await hold([twinOf(port)]);
      const ws = new WebSocket(`ws://[::1]:${port}/_next/webpack-hmr`);
      const received: string[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.onerror = () => reject(new Error('websocket error'));
        ws.onopen = () => ws.send('hello');
        ws.onmessage = (e) => {
          received.push(String(e.data));
          if (received.length === 2) resolve();
        };
      });
      ws.close();
      // The echo of what the page sent, then a message the server pushed on its own.
      expect(received).toEqual(['echo:hello', 'pushed']);
    });

    it('an address already in use: the twin does not start, says which, and leaves nothing listening', async () => {
      const a = await nodalLikeServer(door);
      const b = await nodalLikeServer(door);
      const squatter = createNetServer();
      await new Promise<void>((r) =>
        squatter.listen({ host: '::1', port: b.port, ipv6Only: true }, r),
      );
      cleanups.push(() => closeServer(squatter));

      const err = await holdLoopbackTwins([twinOf(a.port), twinOf(b.port)], {
        onLost: () => {},
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LoopbackTwinError);
      expect(err).toMatchObject({ code: 'LOOPBACK_TWIN_IN_USE', spec: twinOf(b.port) });
      expect((err as Error).message).toBe(`[::1]:${b.port} is already in use by another program`);
      // The twin of the first port, already listening, was closed again.
      expect((await probeLoopbackAddress('::1', a.port)).state).toBe('free');
    });

    it('closing the twins frees [::1] at once, an open stream included', async () => {
      const { port } = await nodalLikeServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: open\n\n'); // and never ends
      });
      const twins = await hold([twinOf(port)]);
      await new Promise<void>((resolve) => {
        const req = request({ host: '::1', port, agent: false }, (res) =>
          res.once('data', () => resolve()),
        );
        req.on('error', () => {});
        req.end();
      });
      await twins.close();
      expect((await probeLoopbackAddress('::1', port)).state).toBe('free');
      expect(await anotherProgramCanListen('::1', port)).toBe('listening');
    });

    it('a twin that stops listening on its own is reported; one stopped by close() is not', async () => {
      const { port } = await nodalLikeServer(door);
      const lost: LoopbackTwinSpec[] = [];
      const twins = await hold([twinOf(port)], lost);
      const server = twins.twins[0]?.server;
      expect(twins.twins[0]?.state).toBe('held');
      server?.emit('error', Object.assign(new Error('boom'), { code: 'EBADF' }));
      expect(lost).toEqual([twinOf(port)]);

      const other = await nodalLikeServer(door);
      const quiet: LoopbackTwinSpec[] = [];
      const t2 = await holdLoopbackTwins([twinOf(other.port)], { onLost: (s) => quiet.push(s) });
      await t2.close();
      expect(quiet).toEqual([]);
    });

    it('when its server is down, the twin drops the connection and keeps holding the address', async () => {
      const { server, port } = await nodalLikeServer(door);
      await hold([twinOf(port)]);
      await closeServer(server);
      await expect(send('::1', port)).rejects.toBeTruthy();
      expect(await anotherProgramCanListen('::1', port)).toBe('EADDRINUSE');
    });
  });
});

/**
 * The smallest WebSocket server the test needs (RFC 6455): the handshake, text
 * frames from the client (masked, under 126 bytes), echoed, then one pushed.
 */
function acceptWebSockets(server: Server): void {
  // An upgraded socket is no longer the HTTP server's: `closeAllConnections`
  // does not reach it, so the test ends it itself.
  const upgraded = new Set<import('node:stream').Duplex>();
  cleanups.push(async () => {
    for (const s of upgraded) s.destroy();
  });
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    const key = String(req.headers['sec-websocket-key']);
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const frame = (text: string): Buffer =>
      Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);
    socket.on('data', (buf: Buffer) => {
      const opcode = (buf[0] ?? 0) & 0x0f;
      if (opcode === 0x8) return socket.end();
      if (opcode !== 0x1) return;
      const len = (buf[1] ?? 0) & 0x7f;
      const mask = buf.subarray(2, 6);
      const payload = Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ (mask[i % 4] ?? 0)));
      socket.write(frame(`echo:${payload.toString()}`));
      setTimeout(() => socket.write(frame('pushed')), 150);
    });
    socket.on('error', () => {});
  });
}
