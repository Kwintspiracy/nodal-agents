// install-probe.test.mjs — the release smokes call the install they booted
// with its proof, on the address it listens on, against REAL servers.
//
// smoke-published.mjs and smoke-upgrade.mjs boot an install in the mode with
// no password, whose dashboard admits no caller without the install's secret
// (packages/auth/src/lib/request-origin.ts). The server here does the same,
// listens on 127.0.0.1 only, and records the address each request was sent to
// (its Host header): the name `localhost` is never what the probe calls.

import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fetchInstall, waitForInstall } from '../lib/install-probe.mjs';

const SECRET = 's'.repeat(64);
const servers = [];
const dirs = [];

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A dashboard that serves only the install's secret, on 127.0.0.1 only. */
async function dashboard() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(
      `${req.method} ${req.url} host=${req.headers.host} ${req.headers.authorization ?? '(none)'}`,
    );
    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      res.writeHead(401, { 'content-type': 'text/html' });
      res.end('<p>run nodal-agents open</p>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<h1>Nodal</h1>');
  });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen };
}

/** The config.json of the booted install. */
function configWith(content) {
  const dir = mkdtempSync(join(tmpdir(), 'install-probe-'));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

describe('the release smokes probe the install with its proof, on its address', () => {
  it('the health wait is served, sent to 127.0.0.1 with the secret of config.json', async () => {
    const { port, seen } = await dashboard();
    const configPath = configWith({ workerSecret: SECRET });
    expect(await waitForInstall({ port, path: '/api/health', configPath, budgetMs: 5_000 })).toBe(
      true,
    );
    expect(seen).toEqual([`GET /api/health host=127.0.0.1:${port} Bearer ${SECRET}`]);
  });

  it('the page fetch renders, sent the same way', async () => {
    const { port, seen } = await dashboard();
    const configPath = configWith({ workerSecret: SECRET });
    const res = await fetchInstall({ port, path: '/', configPath });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<h1');
    expect(seen).toEqual([`GET / host=127.0.0.1:${port} Bearer ${SECRET}`]);
  });

  it('a config.json without a workerSecret is refused before any request is sent', async () => {
    const { port, seen } = await dashboard();
    const configPath = configWith({ ports: { web: port } });
    await expect(
      waitForInstall({ port, path: '/api/health', configPath, budgetMs: 2_000 }),
    ).rejects.toThrow(/workerSecret/);
    await expect(fetchInstall({ port, path: '/', configPath })).rejects.toThrow(/workerSecret/);
    expect(seen).toEqual([]);
  });

  it('a wrong secret is never read as healthy', async () => {
    const { port } = await dashboard();
    const configPath = configWith({ workerSecret: 'w'.repeat(64) });
    expect(await waitForInstall({ port, path: '/api/health', configPath, budgetMs: 1_500 })).toBe(
      false,
    );
  });
});
