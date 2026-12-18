// renderer-folder-first.test.ts — `renderer install` checks the Nodal folder
// before it downloads the page renderer into it (#1217, review pass 5).
//
// The renderer is a program Nodal runs (render_pdf). The command that installs
// it is checked like `up`: before anything in the Nodal folder is read or
// written. It checks the Nodal folder even when NODALAI_RENDERER_DIR puts the
// renderer elsewhere; a renderer folder chosen there is not checked by Nodal.
//
// The download is doubled at its boundary, as in page-renderer.test.ts: the
// real installer, against a local server that serves a small archive (the
// real 120 MB build is never downloaded here). The permission reader is the
// shared stand-in (test-kit): "private" unless a test sets a refusal. What is
// asserted is the state left: the requests the server received, the files
// under the renderer folder.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = await vi.hoisted(async () => {
  // The Nodal folder of this file: never the person's own.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-renderer-folder-'));
  const home = join(root, 'nodal home');
  process.env['NODALAI_HOME'] = home;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  delete process.env['NODALAI_RENDERER_DIR'];
  return { root, home };
});

const privacy = vi.hoisted(() => ({ refusal: null as string | null }));

vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(
    await importOriginal<typeof import('@nodal-agents/shared/private-folder')>(),
    privacy,
  );
});

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { zipSync } from 'fflate';
import { BrowserPlatform } from '@puppeteer/browsers';
import { runRendererInstall } from '../lib/page-renderer.ts';
import { _forgetSaidCheckingForTests } from '../lib/start-lock.ts';

const zip = zipSync({
  'chrome-headless-shell-linux64/chrome-headless-shell': new TextEncoder().encode('#!/bin/sh\n'),
});
const BUILD = '300.0.0.1';

let server: Server;
let baseUrl: string;
let hits = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    if (req.url === `/${BUILD}/linux64/chrome-headless-shell-linux64.zip`) {
      res.writeHead(200, { 'content-length': String(zip.length) }).end(Buffer.from(zip));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(paths.root, { recursive: true, force: true });
});

const install = () => ({
  buildId: BUILD,
  sha256: createHash('sha256').update(zip).digest('hex'),
  baseUrl,
  platform: BrowserPlatform.LINUX,
});

/** Every file under `dir`, relative to the temporary root; none when it is not there. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(relative(paths.root, p));
  }
  return out.sort();
}

const LINE = (): string => `Checking that the Nodal folder ${paths.home} is private…`;

beforeEach(() => {
  _forgetSaidCheckingForTests();
  privacy.refusal = null;
  hits = 0;
  for (const entry of readdirSync(paths.root)) {
    rmSync(join(paths.root, entry), { recursive: true, force: true });
  }
  mkdirSync(paths.home, { recursive: true });
});

/** What `renderer install` wrote on stdout, and how it ended. */
async function run(): Promise<{ out: string; code: number | null; err: unknown }> {
  let out = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  try {
    const ended = await runRendererInstall(install()).then(
      (code) => ({ code, err: null as unknown }),
      (err: unknown) => ({ code: null, err }),
    );
    return { out, ...ended };
  } finally {
    spy.mockRestore();
  }
}

describe('renderer install checks the Nodal folder before it downloads anything @cap:travailler-sur-des-fichiers/moteur', () => {
  it('a folder that cannot be private: the folder refusal; nothing downloaded, nothing written under renderer/', async () => {
    privacy.refusal = 'its owner is another account';
    const { out, code, err } = await run();
    expect(code).toBeNull();
    expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    expect((err as Error).message).toContain(`The folder ${paths.home} is not private`);
    expect(out).toContain(LINE());
    expect(hits).toBe(0);
    expect(filesUnder(join(paths.home, 'renderer'))).toEqual([]);
  });

  it('a renderer folder set elsewhere (NODALAI_RENDERER_DIR): the Nodal folder is still checked, and refused; nothing downloaded there', async () => {
    const elsewhere = join(paths.root, 'shared renderer');
    process.env['NODALAI_RENDERER_DIR'] = elsewhere;
    privacy.refusal = 'its owner is another account';
    try {
      const { code, err } = await run();
      expect(code).toBeNull();
      expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
    } finally {
      delete process.env['NODALAI_RENDERER_DIR'];
    }
    expect(hits).toBe(0);
    expect(filesUnder(elsewhere)).toEqual([]);
  });

  it('a private folder: the step said once, then the renderer downloaded under renderer/, as before', async () => {
    const { out, code } = await run();
    expect(code).toBe(0);
    expect(out.split(LINE()).length - 1).toBe(1);
    expect(hits).toBeGreaterThan(0);
    expect(filesUnder(join(paths.home, 'renderer'))).toContainEqual(
      expect.stringMatching(/chrome-headless-shell$/),
    );
  });
});
