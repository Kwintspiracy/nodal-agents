// up-refuses-taken-port.test.ts — the REAL `nodal-agents up`, run until it
// refuses a port, in a temporary install: what it says, what it refuses, in
// which order, and that it started nothing.
//
// `up` (`src/index.ts up`, through tsx) runs in a child process with a
// temporary NODALAI_HOME and a temporary user profile (the per-user instance
// registry lives under it), on ports given by the test kit, never the local
// install's. Another program, this test, holds `[::1]` of some of the
// install's ports before `up` starts. Each case ends at `up`'s refusal, which
// comes before the database is created or started: nothing is launched past
// it. What is asserted is read from the outside: the launcher's exit code and
// output, and the data directory (no cluster created, no postmaster).
//
// The composition this proves, on each system the CI runs: `up` refuses a
// stranger on an address the port must be free on (the sweep on Windows, the
// plan elsewhere), says the stranger it does not refuse before that refusal
// (the plan; on Windows the sweep's refusal comes first and the plan is not
// reached), and refuses nothing else. Not proven here: that the plan reads
// the ports after our own orphans are stopped (no orphan of ours is made).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { installedPorts, pickFreePort } from '@nodal-agents/test-kit';
import { answerStrangers, portConflictRefusal } from '../lib/ports.ts';
import { livePostmasterPid } from '../lib/postgres.ts';

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'nodal-up-refuses-'));
const WIN = process.platform === 'win32';
/** The pid `up` can name for this test's listeners: netstat gives it on Windows only. */
const OUR_PID = WIN ? process.pid : null;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const V6 = await new Promise<boolean>((done) => {
  const s = createServer();
  s.once('error', () => done(false));
  s.listen({ host: '::1', port: 0, ipv6Only: true }, () => s.close(() => done(true)));
});

interface Install {
  home: string;
  configFile: string;
  dataDir: string;
  ports: { web: number; runner: number; postgres: number };
}

async function newInstall(name: string): Promise<Install> {
  const home = join(root, name);
  mkdirSync(join(home, 'user'), { recursive: true });
  const taken: number[] = [...installedPorts()];
  const draw = async (): Promise<number> => {
    const port = await pickFreePort(taken);
    taken.push(port);
    return port;
  };
  const ports = { web: await draw(), runner: await draw(), postgres: await draw() };
  const configFile = join(home, 'config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      ports,
      workerSecret: randomBytes(32).toString('hex'),
      serverActionsKey: randomBytes(32).toString('base64'),
      authSecret: randomBytes(32).toString('base64'),
      bind: 'loopback',
    }),
  );
  return { home, configFile, dataDir: join(home, 'pg-data'), ports };
}

/** This test, as another program: listening on `[::1]` of `port`, and on nothing else. */
async function holdV6(port: number): Promise<() => Promise<void>> {
  const server: Server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '::1', port, ipv6Only: true }, () => resolve());
  });
  return () => new Promise<void>((r) => server.close(() => r()));
}

/** Run `nodal-agents up` on this install until it exits; its exit code and output. */
async function runUp(install: Install): Promise<{ exitCode: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = install.home;
  env['USERPROFILE'] = join(install.home, 'user');
  env['HOME'] = join(install.home, 'user');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'up'], {
    cwd: cliDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr.on('data', (b: Buffer) => (output += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  try {
    const exitCode = await exited;
    // Colours are on in CI (chalk reads the CI's variables): compare the text.
    return { exitCode, output: output.replace(/\x1b\[[0-9;]*m/g, '') };
  } finally {
    clearTimeout(timer);
  }
}

/** What `up` must have left: no cluster created, no postmaster running. */
function nothingStarted(install: Install): { created: boolean; postmaster: number | null } {
  return {
    created: existsSync(join(install.dataDir, 'PG_VERSION')),
    postmaster: livePostmasterPid(install.dataDir),
  };
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe.skipIf(!V6)(
  `the real \`up\`, until its refusal${V6 ? '' : ' [SKIPPED: needs an IPv6 loopback]'} @cap:installer-et-demarrer/moteur`,
  () => {
    it('[::1] of the web port held by another program: `up` refuses it by name, exits 1, and starts nothing', async () => {
      const install = await newInstall('web-held');
      const release = await holdV6(install.ports.web);
      let run: { exitCode: number | null; output: string };
      try {
        run = await runUp(install);
      } finally {
        await release();
      }
      const refusal = portConflictRefusal(
        [{ port: install.ports.web, address: '[::1]', pid: OUR_PID }],
        install.configFile,
      );
      expect(
        {
          exitCode: run.exitCode,
          refused: count(run.output, `Error: ${refusal}`),
          ...nothingStarted(install),
        },
        run.output,
      ).toEqual({ exitCode: 1, refused: 1, created: false, postmaster: null });
    }, 180_000);

    it('[::1] of the database port and of the web port held: the database one is said and not refused, the web one refused, in that order, once each', async () => {
      const install = await newInstall('database-and-web-held');
      const releaseDb = await holdV6(install.ports.postgres);
      const releaseWeb = await holdV6(install.ports.web);
      let run: { exitCode: number | null; output: string };
      try {
        run = await runUp(install);
      } finally {
        await releaseWeb();
        await releaseDb();
      }
      // The refusal names the web port only: the database's [::1] is not an
      // address that port must be free on.
      const refusal = `Error: ${portConflictRefusal(
        [{ port: install.ports.web, address: '[::1]', pid: OUR_PID }],
        install.configFile,
      )}`;
      let notice = '';
      answerStrangers(
        {
          refused: [],
          seen: [{ name: 'postgres', port: install.ports.postgres, address: '[::1]', pid: null }],
        },
        install.configFile,
        (text) => (notice = text),
      );
      expect(
        {
          exitCode: run.exitCode,
          refused: count(run.output, refusal),
          said: count(run.output, notice),
          saidBeforeRefused:
            run.output.indexOf(notice) > -1 &&
            run.output.indexOf(notice) < run.output.indexOf(refusal),
          ...nothingStarted(install),
        },
        run.output,
      ).toEqual({
        exitCode: 1,
        refused: 1,
        // On Windows the sweep (netstat) refuses before the plan, which says
        // what it sees, is reached.
        said: WIN ? 0 : 1,
        saidBeforeRefused: !WIN,
        created: false,
        postmaster: null,
      });
    }, 180_000);
  },
);
