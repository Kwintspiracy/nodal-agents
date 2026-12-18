// loopback-twin-first-answer.real.test.ts — the REAL dashboard never answers
// before it holds both loopback addresses of its port, in the three ways it is
// launched: `next start`, the package's standalone `server.js`, `next dev`.
//
// Next listens on its address BEFORE it calls `register()`, where the dashboard
// takes the other loopback address (src/instrumentation.ts). So 127.0.0.1
// accepts connections for a moment while [::1] is not held yet. What this test
// proves on the real server, launched the way the CLI launches it (same
// arguments, same PORT and HOSTNAME, a child process the test holds):
//   - a request sent the instant 127.0.0.1 first accepts is answered only once
//     [::1] answers too;
//   - with another program already on [::1], the dashboard exits
//     LOOPBACK_TWIN_IN_USE and that request is never answered;
//   - the server listens on 127.0.0.1 and [::1] of its port and on no other
//     address of the machine.
// It rests on Next's contract that requests wait for `register()`: a Next
// update that broke it turns this red.
//
// It needs a build (`next build`, standalone output) and a machine where a
// server may run: it runs in the CI's e2e job (NODAL_REAL_WEB_BUILD=1, after
// the build), skipped everywhere else, and says so in its title.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LOOPBACK_TWIN_EXIT_CODES, probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILT = existsSync(join(WEB, '.next', 'BUILD_ID'));
const V6 = (await probeLoopbackAddress('::1', 0)).state === 'free';
const ASKED = process.env['NODAL_REAL_WEB_BUILD'] === '1';
// Asked for (the CI step) and unable to run: red, never a green skip.
if (ASKED && !(BUILT && V6)) {
  throw new Error(
    `NODAL_REAL_WEB_BUILD=1 but ${BUILT ? '' : 'no web build (.next/BUILD_ID) '}${V6 ? '' : 'no IPv6 loopback'}: nothing would be proved.`,
  );
}
const RUN = ASKED && BUILT && V6;
const skipped = RUN
  ? ''
  : ' [SKIPPED: needs NODAL_REAL_WEB_BUILD=1, a web build and an IPv6 loopback; runs in the CI e2e job]';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A port free on both loopback addresses. */
async function freePort(): Promise<number> {
  for (;;) {
    const s = createServer();
    const port = await new Promise<number>((r) =>
      s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)),
    );
    await new Promise<void>((r) => s.close(() => r()));
    if ((await probeLoopbackAddress('::1', port)).state === 'free') return port;
  }
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      r(true);
    });
    s.once('error', () => r(false));
  });
}

/** One GET; resolves with the status, or `ERR <code>` when no answer came. */
function get(host: string, port: number): Promise<string> {
  return new Promise((done) => {
    const q = request(
      { host, port, path: '/api/health', agent: false, headers: { host: `localhost:${port}` } },
      (res) => {
        res.resume();
        res.on('end', () => done(String(res.statusCode)));
      },
    );
    q.on('error', (e: NodeJS.ErrnoException) => done(`ERR ${e.code ?? e.message}`));
    q.setTimeout(240_000, () =>
      q.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })),
    );
    q.end();
  });
}

type Form = 'next start' | 'standalone server.js' | 'next dev';

/** `pid` and all its descendants, while they live (/proc on Linux; on Windows `taskkill /T` walks the tree). */
function processTree(pid: number | undefined): number[] {
  if (pid === undefined) return [];
  if (process.platform === 'linux') {
    const out = [pid];
    for (let i = 0; i < out.length; i++) {
      try {
        const kids = readFileSync(`/proc/${out[i]}/task/${out[i]}/children`, 'utf8');
        for (const k of kids.split(/\s+/).filter(Boolean)) out.push(Number(k));
      } catch {
        // Gone already: nothing below it to find.
      }
    }
    return out;
  }
  return [pid];
}

function killTree(pids: number[]): void {
  if (process.platform === 'win32') {
    // taskkill /T walks the tree itself.
    for (const pid of pids.slice(0, 1)) {
      try {
        execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        // Already gone.
      }
    }
    return;
  }
  for (const pid of pids.reverse()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/** The dashboard, launched as the CLI launches it (lib/processes.ts, spawnWeb). */
function launch(form: Form, port: number): { child: ChildProcess; output: () => string } {
  const env = {
    ...process.env,
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    NODE_ENV: (form === 'next dev' ? 'development' : 'production') as 'development' | 'production',
    NEXT_TELEMETRY_DISABLED: '1',
  };
  let child: ChildProcess;
  if (form === 'standalone server.js') {
    const dir = join(WEB, '.next', 'standalone', 'apps', 'web');
    child = spawn(process.execPath, [join(dir, 'server.js')], { cwd: dir, env });
  } else {
    const nextBin = createRequire(join(WEB, 'package.json')).resolve('next/dist/bin/next');
    const sub = form === 'next dev' ? 'dev' : 'start';
    child = spawn(process.execPath, [nextBin, sub, '-H', '127.0.0.1'], { cwd: WEB, env });
  }
  let out = '';
  child.stdout?.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr?.on('data', (c: Buffer) => (out += c.toString()));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  cleanups.push(async () => {
    // The WHOLE tree: `next dev` serves from a worker process of its own, which
    // outlives a parent killed alone, keeps its port and the dev lock of this
    // directory, and makes the next `next dev` refuse to start. Asked to stop
    // first (Next releases its lock), then whatever is left is killed.
    const tree = processTree(child.pid);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    killTree([...new Set([...tree, ...processTree(child.pid)])]);
    await exited;
  });
  return { child, output: () => out };
}

/**
 * From the launch on, every 2 ms: when 127.0.0.1 first accepts, a request is
 * sent at once; the instant [::1] first accepts is noted. Returns when the
 * request has its answer (or its error) and [::1] was seen, or the server exited.
 */
async function firstAnswer(
  child: ChildProcess,
  port: number,
  watchV6: boolean,
): Promise<{
  v4: number | null;
  v6: number | null;
  answeredAt: number | null;
  answer: string | null;
}> {
  const t0 = Date.now();
  let v4: number | null = null;
  let v6: number | null = null;
  let answeredAt: number | null = null;
  let answer: string | null = null;
  const deadline = t0 + 240_000;
  while (Date.now() < deadline) {
    if (v4 === null && (await accepts('127.0.0.1', port))) {
      v4 = Date.now() - t0;
      void get('127.0.0.1', port).then((a) => {
        answeredAt = Date.now() - t0;
        answer = a;
      });
    }
    if (watchV6 && v6 === null && (await accepts('::1', port))) v6 = Date.now() - t0;
    if (answer !== null && (v6 !== null || !watchV6)) break;
    // Exited: done once the request sent has its outcome, or when none was sent.
    if (
      (child.exitCode !== null || child.signalCode !== null) &&
      (v4 === null || answer !== null)
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  return { v4, v6, answeredAt, answer };
}

/** Every non-loopback address of this machine. */
function machineAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a !== undefined && !a.internal && !a.address.startsWith('fe80'))
    .map((a) => a!.address);
}

const FORMS: Form[] = ['next start', 'standalone server.js', 'next dev'];

describe.skipIf(!RUN)(
  `the real dashboard answers only once it holds both loopback addresses${skipped} @cap:installer-et-demarrer/moteur`,
  () => {
    for (const form of FORMS) {
      it(`${form}: the first request is answered after [::1] answers, and it listens on the two loopback addresses only`, async () => {
        const port = await freePort();
        const { child, output } = launch(form, port);
        const seen = await firstAnswer(child, port, true);
        console.warn(`[first-answer] ${form} ${JSON.stringify(seen)}`);
        expect(child.exitCode, output()).toBeNull();
        expect(seen.v4, output()).not.toBeNull();
        expect(seen.v6, output()).not.toBeNull();
        expect(seen.answer, output()).toMatch(/^\d{3}$/);
        expect(seen.v6!).toBeLessThanOrEqual(seen.answeredAt!);
        expect(output()).toContain(
          `[loopback-twin] web LOOPBACK_TWIN_HELD [::1]:${port} -> 127.0.0.1:${port}`,
        );
        for (const address of machineAddresses()) {
          expect(await accepts(address, port), `${address}:${port}`).toBe(false);
        }
      }, 300_000);

      it(`${form}: with another program on [::1], it exits LOOPBACK_TWIN_IN_USE and answers nothing`, async () => {
        const port = await freePort();
        const squatter = createServer((c) => c.end('squatter\n'));
        await new Promise<void>((r) =>
          squatter.listen({ host: '::1', port, ipv6Only: true }, () => r()),
        );
        cleanups.push(() => new Promise<void>((r) => squatter.close(() => r())));
        const { child, output } = launch(form, port);
        const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
        const seen = await firstAnswer(child, port, false);
        const code = await exited;
        console.warn(`[first-answer] ${form} squatted ${JSON.stringify(seen)} exit=${code}`);
        expect(code, output()).toBe(LOOPBACK_TWIN_EXIT_CODES.LOOPBACK_TWIN_IN_USE);
        expect(seen.answer ?? 'none', output()).not.toMatch(/^\d{3}$/);
        expect(output()).toContain(`[loopback-twin] web LOOPBACK_TWIN_IN_USE [::1]:${port}`);
      }, 300_000);
    }
  },
);
