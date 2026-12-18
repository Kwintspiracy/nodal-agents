// own-server.test.ts — the address a program of the install calls its own
// servers on: the one they listen on, never a name. Proved against REAL
// servers: each listens on one address only, and records the address each
// request was sent to (its Host header).

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindAddress,
  installServerUrl,
  OwnServerAddressError,
  ownServerHost,
  ownServerUrl,
} from '../own-server';

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)));
});

async function listening(host: string): Promise<{ port: number; hosts: string[] }> {
  const hosts: string[] = [];
  const server = createServer((req, res) => {
    hosts.push(req.headers.host ?? '');
    res.end('ok');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return { port: (server.address() as AddressInfo).port, hosts };
}

describe('ownServerUrl', () => {
  it('a wildcard bind answers on the loopback address of its family; a specific address on itself', () => {
    expect(ownServerHost('0.0.0.0')).toBe('127.0.0.1');
    expect(ownServerHost('127.0.0.1')).toBe('127.0.0.1');
    expect(ownServerHost('192.168.1.20')).toBe('192.168.1.20');
    expect(ownServerHost('::')).toBe('[::1]');
    expect(ownServerHost('::1')).toBe('[::1]');
    expect(ownServerUrl('0.0.0.0', 3001)).toBe('http://127.0.0.1:3001');
  });

  it('a name is refused, never resolved', () => {
    for (const name of ['localhost', 'my-pc.local', '', ' 127.0.0.1']) {
      expect(() => ownServerHost(name)).toThrow(/not an IP address/);
    }
  });

  it('an IP address a URL cannot carry (an IPv6 zone) is refused like a name, at the same place', () => {
    // `node:net` takes these for IPv6 addresses; the WHATWG URL that fetch
    // calls refuses them. The address is refused where it is composed, so no
    // caller ever reaches `new URL` with it.
    for (const zoned of ['fe80::1%eth0', 'fe80::1%25eth0', 'fe80::1%1']) {
      expect(() => ownServerHost(zoned)).toThrow(OwnServerAddressError);
      expect(() => ownServerUrl(zoned, 3001)).toThrow(/is not an IP address a URL can carry/);
    }
  });

  it('every address given composes into a URL that names that same server', () => {
    for (const bind of [
      '127.0.0.1',
      '0.0.0.0',
      '10.0.0.7',
      '::',
      '::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      const url = new URL(ownServerUrl(bind, 4321));
      expect(url.port).toBe('4321');
      expect(url.protocol).toBe('http:');
    }
  });

  it('a port no server listens on is refused', () => {
    for (const port of [0, -1, 65536, 3.5, Number.NaN]) {
      expect(() => ownServerUrl('127.0.0.1', port)).toThrow(/not a port/);
    }
  });

  for (const bind of ['127.0.0.1', '0.0.0.0']) {
    it(`a server bound on ${bind} is reached on the address given, and that address is never a name`, async () => {
      const { port, hosts } = await listening(bind);
      const res = await fetch(`${ownServerUrl(bind, port)}/api/health`);
      expect(await res.text()).toBe('ok');
      expect(hosts).toEqual([`127.0.0.1:${port}`]);
    });
  }
});

describe('installServerUrl, from config.json', () => {
  it('both binds of config.json give the IPv4 loopback address, on the port of each server', () => {
    const ports = { web: 3000, runner: 3001 };
    expect(bindAddress('loopback')).toBe('127.0.0.1');
    expect(bindAddress('lan')).toBe('0.0.0.0');
    for (const bind of ['loopback', 'lan'] as const) {
      expect(installServerUrl({ bind, ports }, 'web')).toBe('http://127.0.0.1:3000');
      expect(installServerUrl({ bind, ports }, 'runner')).toBe('http://127.0.0.1:3001');
    }
  });

  it('a bind config.json does not know is refused, never read as "lan"', () => {
    for (const bind of ['fe80::1%eth0', 'LAN', '']) {
      expect(() => bindAddress(bind as 'lan')).toThrow(OwnServerAddressError);
    }
  });
});
