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
  holdLoopbackTwin,
  holdOwnLoopbackTwin,
  LOOPBACK_TWIN_EXIT_CODES,
  LOOPBACK_TWIN_MAX_CONNECTIONS,
  INSTALL_PORT_ADDRESSES,
  LoopbackTwinError,
  loopbackTwinExitReason,
  loopbackTwinOf,
  probeLoopbackAddress,
  type HeldLoopbackTwin,
  type LoopbackTwinSpec,
} from '../loopback-twin';

// Skipped only where nobody can listen on ::1 (the probe's `absent`), with the
// system's answer in the title; any other refusal runs the cases, and fails.
const V6_PROBE = await probeLoopbackAddress('::1', 0);
const V6 = V6_PROBE.state !== 'absent';
const needsV6 = V6
  ? ''
  : ` [SKIPPED: this machine has no IPv6 loopback, nobody can listen on ::1 (${'code' in V6_PROBE ? V6_PROBE.code : ''})]`;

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
  spec: LoopbackTwinSpec,
  lost: LoopbackTwinSpec[] = [],
): Promise<HeldLoopbackTwin> {
  const twin = await holdLoopbackTwin(spec, { onLost: (s) => lost.push(s) });
  cleanups.push(() => twin.close());
  return twin;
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
        expect(loopbackTwinOf(bind, 3000)).toEqual({
          port: 3000,
          listen: '::1',
          target: '127.0.0.1',
        });
      }
      expect(loopbackTwinOf('::1', 3001)).toEqual({
        port: 3001,
        listen: '127.0.0.1',
        target: '::1',
      });
    });

    it('a bind that answers on both loopbacks, or on neither, needs no twin', () => {
      for (const bind of ['::', '192.168.1.20', '', 'a-container-name', 'localhost']) {
        expect(loopbackTwinOf(bind, 3000)).toBeNull();
      }
    });

    it('a port no server listens on is refused, never read as "no twin"', () => {
      for (const port of [0, -1, 65536, Number.NaN, 3000.5]) {
        expect(() => loopbackTwinOf('127.0.0.1', port)).toThrow(/^LOOPBACK_TWIN_BAD_PORT /);
      }
    });

    it('one table of the install ports: the browser ones on both loopbacks, the database on 127.0.0.1', () => {
      expect(INSTALL_PORT_ADDRESSES).toEqual({
        web: { served: '127.0.0.1', twin: '::1' },
        runner: { served: '127.0.0.1', twin: '::1' },
        postgres: { served: '127.0.0.1', twin: null },
      });
    });

    it('the exit codes a launcher reads: distinct, none is a crash (1) nor a next dev restart (77)', () => {
      const codes = Object.values(LOOPBACK_TWIN_EXIT_CODES);
      expect(new Set(codes).size).toBe(codes.length);
      expect(codes).not.toContain(1);
      expect(codes).not.toContain(77);
      expect(loopbackTwinExitReason(73)).toBe('LOOPBACK_TWIN_IN_USE');
      expect(loopbackTwinExitReason(71)).toBe('LOOPBACK_TWIN_UNAVAILABLE');
      expect(loopbackTwinExitReason(74)).toBe('LOOPBACK_TWIN_LOST');
      expect(loopbackTwinExitReason(1)).toBeNull();
      expect(loopbackTwinExitReason(null)).toBeNull();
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
      await hold(twinOf(port));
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
      await hold(twinOf(port));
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
      await hold(twinOf(port));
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
      await hold(twinOf(port));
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
      await hold(twinOf(port));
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
      const b = await nodalLikeServer(door);
      const squatter = createNetServer();
      await new Promise<void>((r) =>
        squatter.listen({ host: '::1', port: b.port, ipv6Only: true }, r),
      );
      cleanups.push(() => closeServer(squatter));

      const err = await holdLoopbackTwin(twinOf(b.port), { onLost: () => {} }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(LoopbackTwinError);
      expect(err).toMatchObject({ code: 'LOOPBACK_TWIN_IN_USE', spec: twinOf(b.port) });
      expect((err as Error).message).toBe(`LOOPBACK_TWIN_IN_USE [::1]:${b.port}`);
      await closeServer(squatter);
      // Nothing of the twin was left behind: the address is free once the squatter is gone.
      expect((await probeLoopbackAddress('::1', b.port)).state).toBe('free');
    });

    it('closing the twin frees [::1] at once, an open stream included', async () => {
      const { port } = await nodalLikeServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: open\n\n'); // and never ends
      });
      const twin = await hold(twinOf(port));
      await new Promise<void>((resolve) => {
        const req = request({ host: '::1', port, agent: false }, (res) =>
          res.once('data', () => resolve()),
        );
        req.on('error', () => {});
        req.end();
      });
      await twin.close();
      expect((await probeLoopbackAddress('::1', port)).state).toBe('free');
      expect(await anotherProgramCanListen('::1', port)).toBe('listening');
    });

    it('a twin that stops listening on its own is reported; one stopped by close() is not', async () => {
      const { port } = await nodalLikeServer(door);
      const lost: LoopbackTwinSpec[] = [];
      const twin = await hold(twinOf(port), lost);
      expect(twin.state).toBe('held');
      // Its listening socket closed by something other than `close()`.
      await new Promise<void>((r) => twin.server?.close(() => r()));
      expect(lost).toEqual([twinOf(port)]);

      const other = await nodalLikeServer(door);
      const quiet: LoopbackTwinSpec[] = [];
      const t2 = await holdLoopbackTwin(twinOf(other.port), { onLost: (s) => quiet.push(s) });
      await t2.close();
      expect(quiet).toEqual([]);
    });

    it('an error while it still listens is a failed accept, not a loss: reported, and the twin goes on', async () => {
      const { port } = await nodalLikeServer(door);
      const lost: LoopbackTwinSpec[] = [];
      const failed: string[] = [];
      const twin = await holdLoopbackTwin(twinOf(port), {
        onLost: (s) => lost.push(s),
        onAcceptError: (_s, e) => failed.push(String(e.code)),
      });
      cleanups.push(() => twin.close());
      // What Node does when accept() fails (lib/net.js, onconnection): the
      // error is emitted on the server, whose listening handle is untouched.
      twin.server?.emit(
        'error',
        Object.assign(new Error('accept EMFILE'), { code: 'EMFILE', syscall: 'accept' }),
      );
      expect(failed).toEqual(['EMFILE']);
      expect(lost).toEqual([]);
      expect(twin.server?.listening).toBe(true);
      expect((await send('::1', port)).status).toBe(401);
    });

    it('bounded: beyond its maximum a connection is closed at once and reported, the others go on', async () => {
      const { port } = await nodalLikeServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: open\n\n'); // and never ends
      });
      const full: number[] = [];
      const twin = await holdLoopbackTwin(twinOf(port), {
        onLost: () => {},
        onFull: (_s, max) => full.push(max),
        maxConnections: 2,
      });
      cleanups.push(() => twin.close());
      const open = (): Promise<string> =>
        new Promise((resolve) => {
          const req = request({ host: '::1', port, agent: false }, (res) =>
            res.once('data', (c: Buffer) => resolve(c.toString())),
          );
          req.on('error', (e: NodeJS.ErrnoException) => resolve(`ERR ${e.code}`));
          req.end();
        });
      expect(await open()).toBe('data: open\n\n');
      expect(await open()).toBe('data: open\n\n');
      expect(await open()).toMatch(/^ERR (ECONNRESET|EPIPE)$/);
      expect(full).toEqual([2]);
      expect(twin.server?.listening).toBe(true);
    });

    it('when its server is down, the twin drops the connection and keeps holding the address', async () => {
      const { server, port } = await nodalLikeServer(door);
      await hold(twinOf(port));
      await closeServer(server);
      await expect(send('::1', port)).rejects.toBeTruthy();
      expect(await anotherProgramCanListen('::1', port)).toBe('EADDRINUSE');
    });
  });

  describe.skipIf(!V6)(`a server holds the twin of its own port${needsV6}`, () => {
    /** A server's start, watched: what it logs, and the code it would exit with. */
    function watchedStart(): {
      deps: { exit: (c: number) => void; log: Pick<Console, 'warn' | 'error'> };
      exits: number[];
      lines: string[];
    } {
      const exits: number[] = [];
      const lines: string[] = [];
      return {
        exits,
        lines,
        deps: {
          exit: (c) => exits.push(c),
          log: { warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
        },
      };
    }

    it('its bind is 127.0.0.1: [::1] of its port is held, relayed to it, and said', async () => {
      const { port } = await nodalLikeServer(door);
      const w = watchedStart();
      const twin = await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, w.deps);
      cleanups.push(async () => twin?.close());
      expect(twin?.state).toBe('held');
      expect(w.lines).toEqual([
        `[loopback-twin] web LOOPBACK_TWIN_HELD [::1]:${port} -> 127.0.0.1:${port}`,
      ]);
      expect(w.exits).toEqual([]);
      expect((await send('::1', port)).status).toBe(401);
      expect(await anotherProgramCanListen('::1', port)).toBe('EADDRINUSE');
    });

    it('asked again in the same process (a start hook loaded twice): the same twin, one listener', async () => {
      const { port } = await nodalLikeServer(door);
      const w = watchedStart();
      const first = await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, w.deps);
      cleanups.push(async () => first?.close());
      const again = await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, w.deps);
      expect(again).toBe(first);
      expect(w.exits).toEqual([]);
      expect(w.lines).toHaveLength(1);
      // Closed on purpose, it is no longer held: a later start holds it anew.
      await first?.close();
      expect((await probeLoopbackAddress('::1', port)).state).toBe('free');
      const later = await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, w.deps);
      cleanups.push(async () => later?.close());
      expect(later?.state).toBe('held');
      expect(later).not.toBe(first);
    });

    it('another program on [::1]: the server exits LOOPBACK_TWIN_IN_USE, the log names the address', async () => {
      const { port } = await nodalLikeServer(door);
      const squatter = createNetServer();
      await new Promise<void>((r) => squatter.listen({ host: '::1', port, ipv6Only: true }, r));
      cleanups.push(() => closeServer(squatter));
      const w = watchedStart();
      const twin = await holdOwnLoopbackTwin({ name: 'runner', port, bind: '127.0.0.1' }, w.deps);
      expect(twin).toBeNull();
      expect(w.exits).toEqual([LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_IN_USE]);
      expect(w.lines).toEqual([`[loopback-twin] runner LOOPBACK_TWIN_IN_USE [::1]:${port}`]);
    });

    it('a twin lost once held ends the server with LOOPBACK_TWIN_LOST', async () => {
      const { port } = await nodalLikeServer(door);
      const w = watchedStart();
      const twin = await holdOwnLoopbackTwin({ name: 'web', port, bind: '0.0.0.0' }, w.deps);
      cleanups.push(async () => twin?.close());
      await new Promise<void>((r) => twin?.server?.close(() => r()));
      expect(w.exits).toEqual([LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_LOST]);
      expect(w.lines.at(-1)).toBe(`[loopback-twin] web LOOPBACK_TWIN_LOST [::1]:${port} closed`);
    });

    it('failed accepts and a full twin are said, at most once per period, and the server goes on', async () => {
      const { port } = await nodalLikeServer(door);
      const w = watchedStart();
      const twin = await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, w.deps);
      cleanups.push(async () => twin?.close());
      const emfile = Object.assign(new Error('accept EMFILE'), {
        code: 'EMFILE',
        syscall: 'accept',
      });
      twin?.server?.emit('error', emfile);
      twin?.server?.emit('error', emfile);
      twin?.server?.emit('drop');
      expect(w.exits).toEqual([]);
      expect(w.lines.slice(1)).toEqual([
        `[loopback-twin] web LOOPBACK_TWIN_ACCEPT_ERROR [::1]:${port} EMFILE count=1`,
        `[loopback-twin] web LOOPBACK_TWIN_FULL [::1]:${port} max=${LOOPBACK_TWIN_MAX_CONNECTIONS} dropped=1`,
      ]);
      expect(twin?.server?.listening).toBe(true);
    });

    it('a bind that already answers on both loopbacks: no twin, said, the server goes on', async () => {
      const w = watchedStart();
      expect(await holdOwnLoopbackTwin({ name: 'web', port: 3000, bind: '::' }, w.deps)).toBeNull();
      expect(w.exits).toEqual([]);
      expect(w.lines).toEqual(['[loopback-twin] web LOOPBACK_TWIN_NONE bind=::']);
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

// Out of descriptors, for real: a child process whose limit is lowered (`ulimit
// -n`, POSIX shells only) runs a server and its twin; connections through the
// twin are opened until the process has no descriptor left (its highest count
// is read from /proc/self/fd, Linux). What libuv then does at accept() is the
// system's business: on Linux its "EMFILE trick" closes the pending connections
// itself and Node sees nothing; when the trick fails, Node's `onconnection`
// (lib/net.js) emits 'error' with syscall 'accept' and the handle keeps
// listening. Either way the twin is not LOST: the process does not exit, and
// once the connections are gone the twin serves again. What the child wrote is
// printed, so the CI log shows which of the two happened.
//
// What it needs, asked of the machine rather than read from its name: a shell
// that lowers the limit (`sh -c 'ulimit -n 256'` exits 0), and the list of a
// process's descriptors (/proc/self/fd).
const EMFILE_MISSING = await (async (): Promise<string> => {
  const { spawnSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const missing: string[] = [];
  if (!V6) missing.push('an IPv6 loopback');
  const shell = spawnSync('sh', ['-c', 'ulimit -n 256'], { stdio: 'ignore' });
  if (shell.error !== undefined || shell.status !== 0) {
    missing.push(
      `a shell that lowers the descriptor limit (${shell.error?.message ?? `exit ${shell.status}`})`,
    );
  }
  if (!existsSync('/proc/self/fd')) missing.push('/proc/self/fd');
  return missing.join(', ');
})();
describe.skipIf(EMFILE_MISSING !== '')(
  `out of descriptors in the server's process${EMFILE_MISSING === '' ? '' : ` [SKIPPED: this machine has no ${EMFILE_MISSING}]`} @cap:installer-et-demarrer/moteur`,
  () => {
    it('the twin is not lost: the process stays up and the twin serves again once descriptors are back', async () => {
      const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { spawn } = await import('node:child_process');
      const { createRequire } = await import('node:module');
      const { pathToFileURL } = await import('node:url');
      const { connect } = await import('node:net');
      const dir = mkdtempSync(join(tmpdir(), 'nodal-twin-emfile-'));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      const lib = new URL('../loopback-twin.ts', import.meta.url).href;
      const script = join(dir, 'child.mts');
      writeFileSync(
        script,
        `import { createServer } from 'node:http';\n` +
          `import { holdOwnLoopbackTwin } from ${JSON.stringify(lib)};\n` +
          `const server = createServer((req, res) => { if (req.url === '/hold') return; res.end('ok'); });\n` +
          // The fixture's own server reports its accept errors instead of
          // crashing on them: what is measured here is the twin, not it.
          `server.on('error', (e) => console.log('SERVER_ERROR ' + e.code));\n` +
          `await new Promise((r) => server.listen(0, '127.0.0.1', r));\n` +
          `const port = server.address().port;\n` +
          `await holdOwnLoopbackTwin({ name: 'web', port, bind: '127.0.0.1' }, {\n` +
          `  exit: (c) => { console.log('EXIT ' + c); process.exit(c); },\n` +
          `  log: { warn: (m) => console.log(m), error: (m) => console.log(m) },\n` +
          `});\n` +
          `console.log('READY ' + port);\n` +
          // How many descriptors the process holds, at its highest: the proof
          // that it did run out.
          `const { readdirSync } = await import('node:fs');\n` +
          // Reading the list takes a descriptor itself: refused with EMFILE,
          // that refusal is the proof.
          `let most = 0;\n` +
          `let refused = false;\n` +
          `setInterval(() => {\n` +
          `  try { most = Math.max(most, readdirSync('/proc/self/fd').length); }\n` +
          `  catch (e) { if (e.code === 'EMFILE') refused = true; }\n` +
          `}, 20);\n` +
          `setInterval(() => console.log('FDS ' + most + ' ' + refused), 500);\n`,
      );
      const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
      const child = spawn(
        'sh',
        ['-c', `ulimit -n 256 && exec "${process.execPath}" --import "${tsx}" "${script}"`],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const lines: string[] = [];
      let err = '';
      child.stdout.on('data', (c: Buffer) =>
        lines.push(...c.toString().split('\n').filter(Boolean)),
      );
      child.stderr.on('data', (c: Buffer) => (err += c.toString()));
      const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      });
      const deadline = Date.now() + 20_000;
      while (!lines.some((l) => l.startsWith('READY ')) && Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`child exited: ${lines.join('\n')}\n${err}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      const port = Number(lines.find((l) => l.startsWith('READY '))?.slice(6));
      expect(port).toBeGreaterThan(0);

      // Open and keep connections through the twin, each one parked on a
      // request the server never answers, until the child runs out.
      const held: import('node:net').Socket[] = [];
      for (let i = 0; i < 600; i++) {
        const s = connect({ host: '::1', port });
        s.on('error', () => {});
        s.write(`GET /hold HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
        held.push(s);
        if (i % 50 === 49) await new Promise((r) => setTimeout(r, 200));
      }
      await new Promise((r) => setTimeout(r, 1500));
      for (const s of held) s.destroy();
      await new Promise((r) => setTimeout(r, 1500));

      console.warn(`[emfile child] ${lines.filter((l) => !l.startsWith('FDS ')).join(' | ')}`);
      const fds = lines.filter((l) => l.startsWith('FDS ')).map((l) => l.split(' '));
      const most = Math.max(0, ...fds.map((f) => Number(f[1])));
      const refused = fds.some((f) => f[2] === 'true');
      console.warn(
        `[emfile child] highest descriptor count ${most} of 256, EMFILE seen: ${refused}`,
      );
      expect(most >= 250 || refused).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(lines.filter((l) => l.startsWith('EXIT '))).toEqual([]);
      expect(lines.some((l) => l.includes('LOOPBACK_TWIN_LOST'))).toBe(false);
      const reply = await new Promise<string>((resolve, reject) => {
        const q = request({ host: '::1', port, agent: false, path: '/' }, (res) => {
          let b = '';
          res.on('data', (c: Buffer) => (b += c.toString()));
          res.on('end', () => resolve(`${res.statusCode} ${b}`));
        });
        q.on('error', reject);
        q.end();
      });
      expect(reply).toBe('200 ok');
    }, 60_000);
  },
);
