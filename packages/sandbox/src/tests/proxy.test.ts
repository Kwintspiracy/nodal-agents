// proxy.test.ts — le proxy filtrant côté hôte (#628, D2), sur tous les
// systèmes. Il laisse passer une destination quelconque et REFUSE les ports de
// Nodal sur les adresses locales, pour HTTP, CONNECT et l'upgrade websocket.
// Le vrai filtrage dans un conteneur MXC est prouvé par
// sandbox-proxy-windows.test.ts (Windows, 9711).

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, createServer as createNetServer, Socket } from 'node:net';
import { once } from 'node:events';
import { startNodalProxy, localAddresses, isPublicAddress, type NodalProxy } from '../proxy';

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** Un petit serveur HTTP local qui répond son propre port. */
async function localServer(): Promise<{ port: number; server: Server }> {
  const server = createServer((_q, r) => r.end('ok'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  return { port: (server.address() as { port: number }).port, server };
}

/** GET through the proxy (absolute-form), returns status + body or an error. */
function getThroughProxy(
  proxy: NodalProxy,
  targetUrl: string,
): Promise<{ status: number; body: string }> {
  const proxyPort = Number(new URL(proxy.url).port);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path: targetUrl },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('startNodalProxy @cap:executer-une-commande/moteur', () => {
  it('forwards to a non-Nodal local port, refuses a denied Nodal port (HTTP)', async () => {
    const allowed = await localServer();
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());

    const ok = await getThroughProxy(proxy, `http://127.0.0.1:${allowed.port}/`);
    expect(ok).toEqual({ status: 200, body: 'ok' });

    const refused = await getThroughProxy(proxy, `http://127.0.0.1:${nodal.port}/`);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatch(/nodal endpoint refused/);
    expect(proxy.refusedCount()).toBe(1);
  });

  it('refuses the denied port on ::1 and on a LAN address too, not only 127.0.0.1', async () => {
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());
    for (const host of [
      '::1',
      ...[...localAddresses()].filter(
        (a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && a !== '127.0.0.1' && a !== '0.0.0.0',
      ),
    ]) {
      const r = await getThroughProxy(
        proxy,
        `http://${host.includes(':') ? `[${host}]` : host}:${nodal.port}/`,
      );
      expect(r.status, `host ${host}`).toBe(403);
    }
  });

  it('a remote host on the same port number is NOT refused (only local endpoints)', async () => {
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());
    // 203.0.113.1 (TEST-NET-3) is not local, so the proxy FORWARDS it instead
    // of refusing (403). It is unroutable, so forwarding hangs or errors — both
    // mean "not refused". We only care that the decision is not a 403: race the
    // request against a short timer (a hang to a blackhole never resolves).
    const r = await Promise.race([
      getThroughProxy(proxy, `http://203.0.113.1:${nodal.port}/`).catch(() => ({
        status: 502,
        body: '',
      })),
      new Promise<{ status: number; body: string }>((resolve) =>
        setTimeout(() => resolve({ status: 0, body: 'forwarding (no fast answer)' }), 2000),
      ),
    ]);
    expect(r.status, JSON.stringify(r)).not.toBe(403);
  });

  it('CONNECT to a denied local port is refused, by the RESOLVED address', async () => {
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());
    const proxyPort = Number(new URL(proxy.url).port);
    const sock = connect(proxyPort, '127.0.0.1');
    await once(sock, 'connect');
    sock.write(`CONNECT 127.0.0.1:${nodal.port} HTTP/1.1\r\nHost: 127.0.0.1:${nodal.port}\r\n\r\n`);
    const [chunk] = (await once(sock, 'data')) as [Buffer];
    expect(String(chunk)).toMatch(/^HTTP\/1\.1 403/);
    sock.destroy();
  });

  // Les contournements de la passe 3 : la décision est prise sur l'ADRESSE
  // résolue, pas sur la chaîne de l'hôte.
  it('refuses the denied port reached through a loopback alias (127.0.0.2) and a mapped IPv6', async () => {
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());
    for (const host of ['127.0.0.2', '127.255.255.254', '[::ffff:127.0.0.1]', '[::1]']) {
      const r = await getThroughProxy(proxy, `http://${host}:${nodal.port}/`);
      expect(r.status, `host ${host}`).toBe(403);
    }
  });

  it('refuses the denied port reached through a NAME that resolves to loopback', async () => {
    const nodal = await localServer();
    const proxy = await startNodalProxy([{ port: nodal.port }]);
    closers.push(() => proxy.close());
    // `localhost` resolves to a loopback address without external DNS; the
    // decision must catch it by its resolved address, not its literal string.
    const r = await getThroughProxy(proxy, `http://localhost:${nodal.port}/`);
    expect(r.status).toBe(403);
  });
});

/** Le premier morceau de réponse d'un CONNECT par le proxy. */
async function connectThroughProxy(proxy: NodalProxy, target: string): Promise<string> {
  const sock = connect(Number(new URL(proxy.url).port), '127.0.0.1');
  await once(sock, 'connect');
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const [chunk] = (await once(sock, 'data')) as [Buffer];
  sock.destroy();
  return String(chunk);
}

/** Une requête qui ne répond pas vite (un trou noir) ne fait pas pendre le test. */
function within<T>(p: Promise<T>, fallback: T, ms = 2000): Promise<T> {
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((r) => setTimeout(() => r(fallback), ms)),
  ]);
}

describe('startNodalProxy — pass 4: current interfaces, fail closed, every address @cap:executer-une-commande/moteur', () => {
  it('une adresse devenue locale APRÈS le démarrage est refusée sur un port de Nodal (interfaces relues à chaque connexion)', async () => {
    const nodal = await localServer();
    // Comme `networkInterfaces()` : un ensemble NEUF à chaque lecture, qui dit
    // l'état du moment.
    const appeared: string[] = [];
    const proxy = await startNodalProxy([{ port: nodal.port }], {
      localAddresses: () => new Set([...localAddresses(), ...appeared]),
    });
    closers.push(() => proxy.close());
    // Une interface qui apparaît maintenant (Docker, WSL, un VPN) : TEST-NET-3.
    appeared.push('203.0.113.7');
    const r = await within(getThroughProxy(proxy, `http://203.0.113.7:${nodal.port}/`), {
      status: 0,
      body: '',
    });
    expect(r.status, JSON.stringify(r)).toBe(403);
    const tunnel = await within(connectThroughProxy(proxy, `203.0.113.7:${nodal.port}`), '');
    expect(tunnel).toMatch(/^HTTP\/1\.1 403/);
  });

  it('un nom qui ne se résout pas est REFUSÉ avec un code, et le nom n’est jamais joint', async () => {
    let hits = 0;
    const server = createServer((_q, r) => {
      hits++;
      r.end('reached');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    for (const lookup of [
      async (): Promise<string[]> => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      },
      async (): Promise<string[]> => [],
    ]) {
      const proxy = await startNodalProxy([], { lookup });
      closers.push(() => proxy.close());
      // `localhost` : si le proxy joignait le NOM, Node le résoudrait lui-même
      // vers ce serveur.
      const r = await getThroughProxy(proxy, `http://localhost:${port}/`);
      expect(r.status).toBe(502);
      expect(r.body).toContain('SANDBOX_PROXY_UNRESOLVED');
      expect(await connectThroughProxy(proxy, `localhost:${port}`)).toMatch(
        /^HTTP\/1\.1 502[\s\S]*SANDBOX_PROXY_UNRESOLVED/,
      );
    }
    expect(hits).toBe(0);
  });

  it('chaque adresse résolue est essayée dans l’ordre : une première adresse morte passe à la suivante', async () => {
    // Le serveur n'écoute qu'en IPv4 : `::1` refuse, comme un AAAA cassé.
    const server = createServer((_q, r) => r.end('second-address'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const proxy = await startNodalProxy([], { lookup: async () => ['::1', '127.0.0.1'] });
    closers.push(() => proxy.close());
    expect(await getThroughProxy(proxy, `http://dual.test:${port}/`)).toEqual({
      status: 200,
      body: 'second-address',
    });
    expect(await connectThroughProxy(proxy, `dual.test:${port}`)).toMatch(/^HTTP\/1\.1 200/);
  });
});

describe('startNodalProxy — an upstream that resets the connection is no unhandled error @cap:executer-une-commande/moteur', () => {
  it('le proxy tient le socket amont : un RST de l’amont après la réponse ne lève aucune erreur non gérée, et la réponse était entière', async () => {
    // Un amont qui répond puis RESET la connexion (un service local qui plante,
    // un conteneur qui s'arrête) : sans écouteur d'erreur sur le socket que le
    // proxy a ouvert, Node lève ECONNRESET dans le processus hôte.
    const upstream = createNetServer((s) => {
      s.on('error', () => undefined);
      s.once('data', () => {
        s.write(
          ['HTTP/1.1 200 OK', 'Content-Length: 2', '', 'ok'].join(String.fromCharCode(13, 10)),
        );
        setTimeout(() => s.resetAndDestroy(), 50);
      });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    closers.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const port = (upstream.address() as { port: number }).port;
    const proxy = await startNodalProxy([]);
    closers.push(() => proxy.close());

    const unhandled: unknown[] = [];
    const record = (e: unknown): number => unhandled.push(e);
    process.on('uncaughtException', record);
    try {
      expect(await getThroughProxy(proxy, `http://127.0.0.1:${port}/`)).toEqual({
        status: 200,
        body: 'ok',
      });
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      process.off('uncaughtException', record);
    }
    expect(unhandled.map(String)).toEqual([]);
  });
});

// ─── `publicOnly` : le moteur de rendu de pages (#1082) ─────────────────────
//
// Ce qu'une page écrite par un agent demande ne joint QUE l'internet public :
// aucun port de cette machine (pas seulement ceux de Nodal), aucune adresse
// privée, même par un nom qui s'y résout. La politique du bac à sable, elle,
// reste la même : les tests du dessus la prouvent toujours.

describe('isPublicAddress @cap:travailler-sur-des-fichiers/moteur', () => {
  const none = new Set<string>();
  it.each([
    '127.0.0.1',
    '127.9.9.9',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.0.1',
    'not-an-address',
  ])('%s is not public', (a) => {
    expect(isPublicAddress(a, none)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.4.4'])(
    '%s is public',
    (a) => {
      expect(isPublicAddress(a, none)).toBe(true);
    },
  );

  it("an address of one of this machine's interfaces is never public, even a public one", () => {
    expect(isPublicAddress('8.8.8.8', new Set(['8.8.8.8']))).toBe(false);
  });
});

describe('startNodalProxy — publicOnly @cap:travailler-sur-des-fichiers/moteur', () => {
  it('refuses any local port, not only Nodal’s, over HTTP and CONNECT, and the server is never reached', async () => {
    let reached = 0;
    const server = createServer((_q, r) => {
      reached++;
      r.end('ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const proxy = await startNodalProxy([], {}, { publicOnly: true });
    closers.push(() => proxy.close());

    const r = await getThroughProxy(proxy, `http://127.0.0.1:${port}/`);
    expect(r).toEqual({ status: 403, body: 'a local or private address is refused' });
    expect(await connectThroughProxy(proxy, `127.0.0.1:${port}`)).toMatch(/^HTTP\/1\.1 403/);
    expect(await connectThroughProxy(proxy, `localhost:${port}`)).toMatch(/^HTTP\/1\.1 403/);
    expect(reached).toBe(0);
    expect(proxy.refusedCount()).toBe(3);
  });

  it('a public-looking NAME that resolves to a private address is refused by that address (rebinding)', async () => {
    const proxy = await startNodalProxy(
      [],
      { lookup: async () => ['93.184.216.34', '192.168.1.1'] },
      { publicOnly: true },
    );
    closers.push(() => proxy.close());
    const r = await getThroughProxy(proxy, 'http://looks-public.example/');
    expect(r.status).toBe(403);
  });

  it('without publicOnly, the same local port is forwarded: the sandbox policy is unchanged', async () => {
    const allowed = await localServer();
    const proxy = await startNodalProxy([]);
    closers.push(() => proxy.close());
    expect(await getThroughProxy(proxy, `http://127.0.0.1:${allowed.port}/`)).toEqual({
      status: 200,
      body: 'ok',
    });
  });
});

describe('startNodalProxy — the life of whoever starts it (#1243) @cap:executer-une-commande/moteur', () => {
  const listening = (): number =>
    process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
  /**
   * Les serveurs de ce processus reviennent à `n`, relu jusqu'à 1 s : Node
   * retire un serveur fermé de sa liste un peu APRÈS le rappel de `close`.
   */
  const backTo = async (n: number): Promise<number> => {
    for (let i = 0; i < 50 && listening() > n; i++) await new Promise((r) => setTimeout(r, 20));
    return listening();
  };
  /** Le compte une fois retombés les serveurs que les tests d'avant ont fermés. */
  const quiet = async (): Promise<number> => {
    let last = listening();
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const now = listening();
      if (now === last) return now;
      last = now;
    }
    return last;
  };

  it('started after the abandon: it rejects with the reason and never listens', async () => {
    const before = await quiet();
    const reason = new Error('released');
    await expect(startNodalProxy([], { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    // Read AT ONCE: a server that had listened then closed would still be in
    // Node's list here (it leaves it a little after its close callback).
    expect(listening()).toBe(before);
  });

  it('abandoned while its listen is in flight: closed in its own callback, before it answers', async () => {
    const before = await quiet();
    const abort = new AbortController();
    const starting = startNodalProxy([], { signal: abort.signal });
    const reason = new Error('released');
    abort.abort(reason);
    await expect(starting).rejects.toBe(reason);
    expect(await backTo(before)).toBeLessThanOrEqual(before);
  });

  it('not abandoned: it listens, as before', async () => {
    const abort = new AbortController();
    const proxy = await startNodalProxy([], { signal: abort.signal });
    try {
      expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await proxy.close();
    }
  });
});

describe('startNodalProxy — one way to close, at any moment of its life (#1243, pass 7) @cap:executer-une-commande/moteur', () => {
  /** Un amont qui compte qui le joint et tient chaque connexion ouverte. */
  async function upstream(): Promise<{
    port: number;
    reached: () => number;
    sockets: Socket[];
  }> {
    const sockets: Socket[] = [];
    const server = createNetServer((s) => {
      s.on('error', () => undefined);
      // Lit ce qui arrive, comme un vrai service : un flux en pause ne voit
      // jamais la fin de l'autre côté.
      s.resume();
      sockets.push(s);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(
      () =>
        new Promise<void>((r) => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
    );
    return {
      port: (server.address() as { port: number }).port,
      reached: () => sockets.length,
      sockets,
    };
  }

  /** Une connexion brute au proxy : ce qu'elle reçoit, et sa fin. */
  async function client(proxy: NodalProxy, request: string) {
    const sock = connect(Number(new URL(proxy.url).port), '127.0.0.1');
    sock.on('error', () => undefined);
    let received = '';
    sock.on('data', (d) => (received += String(d)));
    const ended = once(sock, 'close').then(() => undefined);
    await once(sock, 'connect');
    sock.write(request);
    closers.push(() => void sock.destroy());
    return { sock, received: () => received, ended };
  }

  const requests = {
    'a request': (host: string) => `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
    'a CONNECT tunnel': (host: string) => `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
    'a websocket upgrade': (host: string) =>
      `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  } as const;
  const ways = ['close()', 'the signal'] as const;
  const cases = Object.keys(requests).flatMap((r) =>
    ways.map((w) => [r as keyof typeof requests, w] as const),
  );

  it.each(cases)(
    '%s held in its name resolution when the proxy is closed by %s: nothing reaches upstream, nothing is written, the client is cut',
    async (kind, way) => {
      const up = await upstream();
      let release!: (addrs: string[]) => void;
      let asked!: () => void;
      const resolving = new Promise<void>((r) => (asked = r));
      const abort = new AbortController();
      const proxy = await startNodalProxy([], {
        signal: abort.signal,
        lookup: () => {
          asked();
          return new Promise<string[]>((r) => (release = r));
        },
      });
      const c = await client(proxy, requests[kind](`held.test:${up.port}`));
      await resolving;

      const closing =
        way === 'close()' ? proxy.close() : (abort.abort(new Error('released')), undefined);
      await c.ended;
      // The name resolves AFTER the close: what arrives is tidied on arrival.
      release(['127.0.0.1']);
      await closing;
      await new Promise((r) => setTimeout(r, 200));
      expect(up.reached()).toBe(0);
      expect(c.received()).toBe('');
    },
  );

  it.each(Object.keys(requests) as (keyof typeof requests)[])(
    '%s held in its name resolution, then refused by its address after the close: nothing is counted, nothing is written',
    async (kind) => {
      let release!: (addrs: string[]) => void;
      let asked!: () => void;
      const resolving = new Promise<void>((r) => (asked = r));
      const proxy = await startNodalProxy(
        [],
        {
          lookup: () => {
            asked();
            return new Promise<string[]>((r) => (release = r));
          },
        },
        { publicOnly: true },
      );
      const c = await client(proxy, requests[kind]('held.test:80'));
      await resolving;
      await proxy.close();
      await c.ended;
      // A local address: refused, were the proxy still open.
      release(['127.0.0.1']);
      await new Promise((r) => setTimeout(r, 100));
      expect(proxy.refusedCount()).toBe(0);
      expect(c.received()).toBe('');
    },
  );

  it.each(cases)(
    '%s held in its connection to the first address when the proxy is closed by %s: no other address is tried, nothing reaches upstream',
    async (kind, way) => {
      const up = await upstream();
      const tried: string[] = [];
      let connecting!: () => void;
      const inFlight = new Promise<void>((r) => (connecting = r));
      const abort = new AbortController();
      const proxy = await startNodalProxy([], {
        signal: abort.signal,
        lookup: async () => ['192.0.2.1', '127.0.0.1'],
        connect: (port, address) => {
          tried.push(address);
          if (address === '127.0.0.1') return connect(port, address);
          // An attempt that never answers: it is in flight until destroyed.
          connecting();
          return new Socket();
        },
      });
      const c = await client(proxy, requests[kind](`held.test:${up.port}`));
      await inFlight;

      if (way === 'close()') await proxy.close();
      else abort.abort(new Error('released'));
      await c.ended;
      await new Promise((r) => setTimeout(r, 200));
      expect(tried).toEqual(['192.0.2.1']);
      expect(up.reached()).toBe(0);
      expect(c.received()).toBe('');
    },
  );

  it.each(cases)(
    '%s already open is cut when the proxy is closed by %s, on both sides',
    async (kind, way) => {
      const up = await upstream();
      const abort = new AbortController();
      const proxy = await startNodalProxy([], { signal: abort.signal });
      const c = await client(proxy, requests[kind](`127.0.0.1:${up.port}`));
      // The proxy reached upstream: the connection is open through it.
      for (let i = 0; i < 100 && up.reached() === 0; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(up.reached()).toBe(1);
      const upstreamSide = once(up.sockets[0]!, 'close');

      if (way === 'close()') await proxy.close();
      else abort.abort(new Error('released'));
      await c.ended;
      await upstreamSide;
      expect(c.sock.destroyed).toBe(true);
      expect(up.sockets[0]!.destroyed).toBe(true);
    },
  );
});
