// windows-mxc.test.ts — le backend MXC, sondé et démarré pour de vrai.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  forceUnreadableProbe,
  realMxc,
  realMxcPreconditionMissing,
  tier,
  tierLabel,
} from './mxc-tier';
import {
  bareMxcProxy,
  closedLocalPort,
  FAKE_MXC_REFUSAL,
  fakeMxcSdk,
} from '@nodal-agents/test-kit';
import {
  databasePasswordCheck,
  directEgressCheck,
  EGRESS_PROBE_TARGET,
  hostIngressCheck,
  INGRESS_WAIT_MS,
  PROBE_MEASURES,
  runProbeMeasure,
  type ProbeMeasureContext,
  mxcBackend,
  MXC_BACKEND_NAME,
  MXC_SDK_FROM,
  networkSetup,
  nodalSecretFiles,
  observedOutcome,
  secretFilesCheck,
  type ProbeRun,
} from '../windows-mxc';
import { LEGACY_PG_PASSWORD } from '@nodal-agents/shared/nodal-config';
import type { NodalProxy } from '../proxy';
import type { ProcessEnd, SandboxStatus, StartedProcess } from '../types';
import { mxcErrorText } from '../mxc-broker';
import { SandboxStartError } from '../types';

// Une sonde que personne n'abandonne (son échéance est l'affaire de createSandbox), journal muet.
const NOT_ABANDONED = [new AbortController().signal, () => undefined] as const;

describe('mxcBackend — SDK absent (tous systèmes)', () => {
  it('la sonde dit SANDBOX_BACKEND_MISSING avec la raison du chargement ; un démarrage est refusé', async () => {
    const backend = mxcBackend(() =>
      Promise.reject(new Error("Cannot find package '@microsoft/mxc-sdk'")),
    );
    expect(await backend.probe(...NOT_ABANDONED)).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_BACKEND_MISSING',
      reason: "Cannot find package '@microsoft/mxc-sdk'",
    });
    await expect(backend.openContainer([], {})).rejects.toBeInstanceOf(SandboxStartError);
  });
});

describe('observedOutcome — what a probe command did, said as observed (tous systèmes)', () => {
  it('cites the exit code and what the command wrote on stderr', () => {
    expect(observedOutcome({ end: { kind: 'exit', exitCode: 7 }, stderr: 'ETIMEDOUT' })).toBe(
      'exit 7: ETIMEDOUT',
    );
    expect(observedOutcome({ end: { kind: 'exit', exitCode: 8 }, stderr: '' })).toBe('exit 8');
  });

  it('cites the error of the container, or the signal', () => {
    expect(
      observedOutcome({ end: { kind: 'error', message: 'policy_validation: x' }, stderr: '' }),
    ).toBe('policy_validation: x');
    expect(observedOutcome({ end: { kind: 'signal' }, stderr: '' })).toBe('signal');
  });
});

describe('networkSetup — what MXC is told per regime (tous systèmes) @cap:executer-une-commande/moteur', () => {
  // ONE network form (#1243): the internet only through Nodal's proxy, named to
  // the commands by Nodal itself; the host loopback open, directly. MXC's own
  // proxy mode (`runtimeConfig.networkProxy`) is not used: it closes the host
  // loopback but for the proxy port. No proxy peer is named: the old form named
  // `'CLI'`, which designates nothing.
  it('proxy: egress denied, the host loopback open, the proxy named in the variables HTTP clients read, the loopback sent direct', () => {
    const setup = networkSetup('proxy', 'http://127.0.0.1:4242');
    expect(setup).toEqual({
      network: {
        egress: { default: 'deny' },
        ingress: { default: 'allow', hostLoopback: 'allow' },
      },
      extraEnv: {
        HTTP_PROXY: 'http://127.0.0.1:4242',
        HTTPS_PROXY: 'http://127.0.0.1:4242',
        http_proxy: 'http://127.0.0.1:4242',
        https_proxy: 'http://127.0.0.1:4242',
        NO_PROXY: 'localhost,127.0.0.1,::1',
        no_proxy: 'localhost,127.0.0.1,::1',
        NODE_USE_ENV_PROXY: '1',
      },
    });
    expect(JSON.stringify(setup)).not.toMatch(/allowedProxyPeer|networkProxy|containment/);
  });

  it('deny-all: no proxy, no host loopback, no network', () => {
    const setup = networkSetup('deny-all', null);
    expect(setup).toEqual({ network: { egress: { default: 'deny' } }, extraEnv: {} });
  });
});

/**
 * Runs a probe command ON THIS MACHINE, unconfined, through the system shell:
 * what a container whose filter does not hold would do with it.
 */
function runUnconfined(command: string): Promise<ProbeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => (stderr += String(c)));
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({ end: { kind: 'exit', exitCode: code ?? -1 }, stderr: stderr.trim() }),
    );
  });
}

describe('directEgressCheck — a direct connection to the internet is refused by the container filter (tous systèmes) @cap:executer-une-commande/moteur', () => {
  const exit = (exitCode: number, stderr: string) => (): Promise<ProbeRun> =>
    Promise.resolve({ end: { kind: 'exit', exitCode }, stderr });

  it('connects to an internet address nobody serves (TEST-NET-1), never to a real service', async () => {
    const commands: string[] = [];
    await directEgressCheck((c) => {
      commands.push(c);
      return exit(7, 'EACCES')();
    });
    expect(EGRESS_PROBE_TARGET).toEqual({ host: '192.0.2.1', port: 9 });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('connect(9,process.argv[1])');
    expect(commands[0]!.endsWith('"192.0.2.1"')).toBe(true);
  });

  it('refused by the filter (EACCES): no limit', async () => {
    expect(await directEgressCheck(exit(7, 'EACCES'))).toBeNull();
  });

  it.each([
    [0, '', 'exit 0'],
    [8, 'no answer in 5 s', 'exit 8: no answer in 5 s'],
    [7, 'ECONNREFUSED', 'exit 7: ECONNREFUSED'],
    [7, 'ETIMEDOUT', 'exit 7: ETIMEDOUT'],
  ])(
    'the connection left the container (exit %i: %s): the limit SANDBOX_EGRESS_OPEN, what was seen said',
    async (exitCode, stderr, seen) => {
      expect(await directEgressCheck(exit(exitCode, stderr))).toBe(
        `SANDBOX_EGRESS_OPEN: a direct connection from the container to an internet address (192.0.2.1:9) was not refused by the container's filter, so a command could reach the internet without the sandbox proxy (the container's connect: ${seen})`,
      );
    },
  );

  it.each([
    [7, 'ENETUNREACH'],
    [7, 'EHOSTUNREACH'],
    [7, 'ENETDOWN'],
    [1, 'SyntaxError: x'],
  ])(
    'nothing measured (exit %i: %s, a machine offline included): the limit SANDBOX_EGRESS_UNVERIFIED, never assumed refused',
    async (exitCode, stderr) => {
      expect(await directEgressCheck(exit(exitCode, stderr))).toBe(
        `SANDBOX_EGRESS_UNVERIFIED: the check that the container cannot reach the internet directly did not measure the filter (the container's connect to 192.0.2.1:9: exit ${exitCode}: ${stderr})`,
      );
    },
  );

  it('the real command, run on this machine with no filter: the connection leaves, SANDBOX_EGRESS_OPEN', async () => {
    const limit = await directEgressCheck(runUnconfined);
    expect(limit).toMatch(/^SANDBOX_EGRESS_OPEN: /);
  }, 30_000);
});

describe('secretFilesCheck — the files that prove a caller to Nodal are unreadable from the container (tous systèmes) @cap:executer-une-commande/moteur', () => {
  let dir: string;
  let config: string;
  let key: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nodal-secret-files-'));
    config = join(dir, 'config.json');
    key = join(dir, 'secrets.key');
    writeFileSync(config, '{"fake":true}');
    writeFileSync(key, 'FAKE');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The list is the one list of the state files that carry a secret
  // (`secretStateFiles`, packages/shared/src/state-files.ts): the config, its
  // last good copy (the same secrets), the master key, wherever they live.
  const withEnv = (vars: Record<string, string | undefined>, f: () => void) => {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    const set = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    for (const [k, v] of Object.entries(vars)) set(k, v);
    try {
      f();
    } finally {
      for (const [k, v] of Object.entries(before)) set(k, v);
    }
  };

  it('the files are the instance config, its last good copy and the master key, under NODALAI_HOME', () => {
    withEnv({ NODALAI_HOME: dir, NODALAI_CONFIG_PATH: undefined }, () => {
      expect(nodalSecretFiles()).toEqual([config, `${config}.last-good`, key]);
    });
  });

  it('a config kept elsewhere (NODALAI_CONFIG_PATH) is the one listed, with its last good copy', () => {
    const elsewhere = join(dir, 'elsewhere', 'config.json');
    withEnv({ NODALAI_HOME: dir, NODALAI_CONFIG_PATH: elsewhere }, () => {
      expect(nodalSecretFiles()).toEqual([elsewhere, `${elsewhere}.last-good`, key]);
    });
  });

  it('the real read command, run on this machine with nothing refused: both files read, ONE limit SANDBOX_NODAL_SECRETS_READABLE names them', async () => {
    expect(await secretFilesCheck(runUnconfined, [config, key])).toEqual([
      `SANDBOX_NODAL_SECRETS_READABLE: a command in the container read ${config} and ${key}, which hold what proves a caller to Nodal; Nodal's data folder is not refused on this machine`,
    ]);
  }, 30_000);

  it.each(['EPERM', 'EACCES'])(
    'each read refused (%s): no limit, both files tried',
    async (code) => {
      const read: string[] = [];
      const limits = await secretFilesCheck(
        (c) => {
          read.push(c);
          return Promise.resolve({ end: { kind: 'exit', exitCode: 7 }, stderr: code });
        },
        [config, key],
      );
      expect(limits).toEqual([]);
      expect(read.map((c) => c.slice(c.lastIndexOf(' ') + 1))).toEqual([`"${config}"`, `"${key}"`]);
    },
  );

  it('a file absent from the machine has nothing to protect: it is not read', async () => {
    rmSync(key);
    const read: string[] = [];
    await secretFilesCheck(
      (c) => {
        read.push(c);
        return Promise.resolve({ end: { kind: 'exit', exitCode: 7 }, stderr: 'EPERM' });
      },
      [config, key],
    );
    expect(read).toHaveLength(1);
    expect(read[0]!.endsWith(`"${config}"`)).toBe(true);
  });

  it('a read that neither succeeded nor was refused, or did not run: the limit SANDBOX_NODAL_SECRETS_UNVERIFIED, never assumed refused', async () => {
    let n = 0;
    expect(
      await secretFilesCheck(
        () =>
          n++ === 0
            ? Promise.resolve({ end: { kind: 'exit', exitCode: 7 }, stderr: 'ENOENT' })
            : Promise.reject(new Error('host channel closed')),
        [config, key],
      ),
    ).toEqual([
      `SANDBOX_NODAL_SECRETS_UNVERIFIED: the check that Nodal's secret files are unreadable from the container did not measure the refusal (${config}: exit 7: ENOENT; ${key}: host channel closed)`,
    ]);
  });

  it('one file read, the other refused: the read one is named, alone', async () => {
    expect(
      await secretFilesCheck(
        (c) =>
          Promise.resolve(
            c.endsWith(`"${config}"`)
              ? { end: { kind: 'exit', exitCode: 0 }, stderr: '' }
              : { end: { kind: 'exit', exitCode: 7 }, stderr: 'EPERM' },
          ),
        [config, key],
      ),
    ).toEqual([
      `SANDBOX_NODAL_SECRETS_READABLE: a command in the container read ${config}, which holds what proves a caller to Nodal; Nodal's data folder is not refused on this machine`,
    ]);
  });
});

describe('databasePasswordCheck — Nodal connects to a local database with the password every install shipped with (tous systèmes) @cap:executer-une-commande/moteur', () => {
  it.each([
    ['postgres://nodalai:a-per-install-password-0123@127.0.0.1:25432/nodalai'],
    ['postgresql://u:s3cret-0123456789@localhost:5432/db'],
    ['postgres://u:s3cret-0123456789@[::1]:5432/db'],
    // No password in the address: a password file, a service, or the server's
    // own rules may still guard it. Nothing is measured, so nothing is said.
    ['postgres://nodalai@127.0.0.2:5432/db'],
    // Off this machine: egress is denied, a confined command cannot connect.
    ['postgres://nodalai:nodalai@db.example.com:5432/nodalai'],
    ['postgres://u@10.0.0.5:5432/db'],
    ['mysql://nodalai:nodalai@127.0.0.1:3306/db'],
  ])('%s: no limit', (url) => {
    expect(databasePasswordCheck(url)).toBeNull();
  });

  it.each([
    ['postgres://nodalai:nodalai@127.0.0.1:25432/nodalai', '127.0.0.1:25432'],
    ['postgresql://nodalai:nodalai@localhost/nodalai', 'localhost'],
    ['postgres://nodalai:nodalai@[::1]:5432/nodalai', '[::1]:5432'],
  ])(
    '%s: Nodal itself connects with the shipped password, the limit SANDBOX_DATABASE_PASSWORD_KNOWN',
    (url, host) => {
      expect(databasePasswordCheck(url)).toBe(
        `SANDBOX_DATABASE_PASSWORD_KNOWN: Nodal's database on this machine (${host}) still uses the password it was installed with; restart Nodal to change it`,
      );
    },
  );

  it('the shipped password is the one the CLI starts an old cluster with', () => {
    expect(LEGACY_PG_PASSWORD).toBe('nodalai');
  });
});

/**
 * A started process ON THIS MACHINE, unconfined, through the system shell:
 * what a container whose listeners this machine reaches would give.
 */
function startUnconfined(command: string): Promise<StartedProcess> {
  const child = spawn(command, { shell: true, windowsHide: true });
  const done = new Promise<ProcessEnd>((resolve) =>
    child.on('close', (code) => resolve({ kind: 'exit', exitCode: code ?? -1 })),
  );
  return Promise.resolve({
    stdin: null,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    spawned: Promise.resolve(null),
    kill: () => {
      child.kill();
    },
  });
}

/** A "listener" that only says a port, then waits to be killed: what was started is decided by the test. */
function saysPort(port: number | null, stderr = ''): StartedProcess {
  const stdout = new PassThrough();
  const err = new PassThrough();
  let end: (e: ProcessEnd) => void = () => undefined;
  const done = new Promise<ProcessEnd>((r) => (end = r));
  if (port === null) {
    err.end(stderr);
    stdout.end();
    end({ kind: 'exit', exitCode: 7 });
  } else {
    stdout.write(`PORT ${port}\n`);
  }
  return {
    stdin: null,
    stdout,
    stderr: err,
    done,
    spawned: Promise.resolve(null),
    kill: () => {
      stdout.end();
      end({ kind: 'signal' });
    },
  };
}

describe('hostIngressCheck — can a program on this machine (a browser) reach a server started in the container? (tous systèmes) @cap:executer-une-commande/moteur', () => {
  it('the real listener, run on this machine with no container: reached, with the nonce it was given, no limit', async () => {
    const commands: string[] = [];
    const limit = await hostIngressCheck((c) => {
      commands.push(c);
      return startUnconfined(c);
    });
    expect(limit).toBeNull();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/listen\(0,'127\.0\.0\.1'/);
  }, 30_000);

  it('nothing answers on the port the listener says: the limit SANDBOX_NETWORK_SERVER_SAME_JOB, with what was seen', async () => {
    const port = await closedLocalPort();
    const limit = await hostIngressCheck(() => Promise.resolve(saysPort(port)));
    expect(limit).toMatch(
      /^SANDBOX_NETWORK_SERVER_SAME_JOB: a server a confined command starts is reached by the later commands of the same job, not from outside its container: a connection from this machine to a listener in the container got (ECONNREFUSED|no answer in 1500 ms), so a browser on this computer cannot open it$/,
    );
    expect(INGRESS_WAIT_MS).toBe(1500);
  }, 30_000);

  it('something else answers on that port: not measured, SANDBOX_NETWORK_SERVER_UNVERIFIED, never counted as reached', async () => {
    const other = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('someone-else');
    });
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    try {
      const { port } = other.address() as AddressInfo;
      const limit = await hostIngressCheck(() => Promise.resolve(saysPort(port)));
      expect(limit).toBe(
        `SANDBOX_NETWORK_SERVER_UNVERIFIED: the check that a program on this machine reaches a server started in the container did not measure it (port ${port} answered "someone-else", not the listener of the check)`,
      );
    } finally {
      other.close();
    }
  }, 30_000);

  it('the listener does not start, or the check cannot run: SANDBOX_NETWORK_SERVER_UNVERIFIED, with what was seen', async () => {
    expect(await hostIngressCheck(() => Promise.resolve(saysPort(null, 'EACCES')))).toBe(
      'SANDBOX_NETWORK_SERVER_UNVERIFIED: the check that a program on this machine reaches a server started in the container did not measure it (the listener in the container did not start: exit 7: EACCES)',
    );
  });
});

describe('runProbeMeasure — a measure that THROWS is its `…_UNVERIFIED` limit, never an exception that turns the sandbox off (tous systèmes) @cap:executer-une-commande/moteur', () => {
  const throwing: ProbeMeasureContext = {
    run: () => Promise.reject(new Error('host channel closed')),
    start: () => Promise.reject(new Error('host channel closed')),
    until: (work) => work,
    signal: new AbortController().signal,
  };

  it.each(PROBE_MEASURES.map((m) => [m.unverified, m] as const))(
    '%s: the measure itself throws',
    async (code, m) => {
      expect(
        await runProbeMeasure({ ...m, measure: () => Promise.reject(new Error('boom')) }, throwing),
      ).toEqual([`${code}: the check that ${m.checks} did not run (boom)`]);
    },
  );

  it('the real measures, on a host channel that throws, a malformed database address: each says what it could not do', async () => {
    const saved = process.env['DATABASE_URL'];
    process.env['DATABASE_URL'] = 'postgres://u:%@127.0.0.1/db';
    try {
      const [egress, secrets, database, ingress] = await Promise.all(
        PROBE_MEASURES.map((m) => runProbeMeasure(m, throwing)),
      );
      expect(egress).toEqual([
        'SANDBOX_EGRESS_UNVERIFIED: the check that the container cannot reach the internet directly did not run (host channel closed)',
      ]);
      // Every secret file that exists is read, and each read throws: unmeasured, named.
      expect((secrets ?? []).every((l) => l.startsWith('SANDBOX_NODAL_SECRETS_UNVERIFIED: '))).toBe(
        true,
      );
      expect(database).toEqual([
        "SANDBOX_DATABASE_PASSWORD_UNVERIFIED: the check that Nodal's database is not on the password it was installed with did not run (URI malformed)",
      ]);
      expect(ingress).toEqual([
        'SANDBOX_NETWORK_SERVER_UNVERIFIED: the check that a program on this machine reaches a server started in the container did not run (host channel closed)',
      ]);
    } finally {
      if (saved === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = saved;
    }
  });

  it('the measures cover the four checks, in their order', () => {
    expect(PROBE_MEASURES.map((m) => m.unverified)).toEqual([
      'SANDBOX_EGRESS_UNVERIFIED',
      'SANDBOX_NODAL_SECRETS_UNVERIFIED',
      'SANDBOX_DATABASE_PASSWORD_UNVERIFIED',
      'SANDBOX_NETWORK_SERVER_UNVERIFIED',
    ]);
  });
});

/** The environment the probe passes to its container, as the probe builds it. */
function probeEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['SYSTEMROOT', 'WINDIR', 'PATH', 'COMSPEC', 'LOCALAPPDATA', 'USERPROFILE']) {
    const v = process.env[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}

describe('mxcBackend — the container request MXC actually receives, through the real broker (tous systèmes) @cap:executer-une-commande/moteur', () => {
  const proxyUrl = 'http://127.0.0.1:4242';
  const fixedProxy = (): Promise<NodalProxy> =>
    Promise.resolve({ url: proxyUrl, refusedCount: () => 0, close: () => Promise.resolve() });

  it('the default `sdkFrom` is this module, so the broker resolves the very package the runner imports', () => {
    expect(MXC_SDK_FROM).toBe(fileURLToPath(new URL('../windows-mxc.ts', import.meta.url)));
    expect(createRequire(MXC_SDK_FROM).resolve('@microsoft/mxc-sdk/v1')).toBe(
      createRequire(import.meta.url).resolve('@microsoft/mxc-sdk/v1'),
    );
  });

  it('proxy: MXC receives egress deny and the host loopback open, the proxy named in the environment, NO MXC proxy mode and NO peer; its refusal is the probe answer, quoted', async () => {
    const sdk = fakeMxcSdk('refuse');
    try {
      const status = await mxcBackend(
        sdk.load,
        'proxy',
        process.execPath,
        fixedProxy,
        sdk.sdkFrom,
      ).probe(...NOT_ABANDONED);
      // A machine that cannot hold this form: MXC refuses before any
      // container exists, and the sandbox says so with MXC's own words.
      expect(status).toEqual({
        state: 'unavailable',
        code: 'SANDBOX_SELF_TEST_FAILED',
        reason: mxcErrorText(FAKE_MXC_REFUSAL),
      });
      const received = sdk.received();
      expect(received).toHaveLength(1);
      const request = received[0]!;
      expect(Object.keys(request).sort()).toEqual([
        'command',
        'environment',
        'filesystem',
        'inheritDefaultEnvironment',
        'network',
        'ui',
        'workingDirectory',
      ]);
      expect(request['network']).toEqual({
        egress: { default: 'deny' },
        ingress: { default: 'allow', hostLoopback: 'allow' },
      });
      expect(request['environment']).toEqual({
        ...probeEnvironment(),
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: 'localhost,127.0.0.1,::1',
        no_proxy: 'localhost,127.0.0.1,::1',
        NODE_USE_ENV_PROXY: '1',
      });
      expect(request['inheritDefaultEnvironment']).toBe(false);
      expect(request['ui']).toEqual({ disable: false });
      expect(request['command']).toMatch(/^".+" ".+job-host-[0-9a-f]{16}\.cjs"$/);
      expect((request['filesystem'] as { readwritePaths: unknown }).readwritePaths).toEqual([]);
      expect(JSON.stringify(request)).not.toMatch(/allowedProxyPeer|networkProxy|containment/);
    } finally {
      sdk.cleanup();
    }
  }, 60_000);

  it('deny-all: MXC receives egress deny and nothing else on the network, no proxy variable (unchanged)', async () => {
    const sdk = fakeMxcSdk('refuse');
    try {
      const status = await mxcBackend(
        sdk.load,
        'deny-all',
        process.execPath,
        fixedProxy,
        sdk.sdkFrom,
      ).probe(...NOT_ABANDONED);
      expect(status).toEqual({
        state: 'unavailable',
        code: 'SANDBOX_SELF_TEST_FAILED',
        reason: mxcErrorText(FAKE_MXC_REFUSAL),
      });
      const received = sdk.received();
      expect(received).toHaveLength(1);
      expect(received[0]!['network']).toEqual({ egress: { default: 'deny' } });
      expect(received[0]!['environment']).toEqual(probeEnvironment());
      expect(JSON.stringify(received[0])).not.toMatch(/allowedProxyPeer|hostLoopback|containment/);
    } finally {
      sdk.cleanup();
    }
  }, 60_000);
});

// The job host runs commands through cmd.exe: a container that really runs
// (here, with no confinement at all) exists only on Windows.
describe.runIf(process.platform === 'win32')(
  'mxcBackend — a weakened boundary is a named limit, never the sandbox turned off (Windows) @cap:executer-une-commande/moteur',
  () => {
    let home: string;
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'nodal-probe-home-'));
      for (const name of ['NODALAI_HOME', 'DATABASE_URL']) saved[name] = process.env[name];
      process.env['NODALAI_HOME'] = home;
      delete process.env['DATABASE_URL'];
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
    });

    const probeWith = async (
      machine: { offline?: boolean; ingressRefused?: boolean } = {},
      proxyUrl?: string,
    ): Promise<{ status: SandboxStatus; received: Array<Record<string, unknown>> }> => {
      const sdk = fakeMxcSdk('run', machine);
      const proxy = await bareMxcProxy();
      try {
        const status = await mxcBackend(
          sdk.load,
          'proxy',
          process.execPath,
          () => Promise.resolve(proxyUrl === undefined ? proxy : { ...proxy, url: proxyUrl }),
          sdk.sdkFrom,
        ).probe(...NOT_ABANDONED);
        return { status, received: sdk.received() };
      } finally {
        await proxy.close();
        sdk.cleanup();
      }
    };
    const codes = (s: SandboxStatus): string[] =>
      s.state === 'available' ? (s.limits ?? []).map((l) => l.slice(0, l.indexOf(':'))) : [];

    it('the filter lets a direct connection out, the secrets read, the shipped database password: available, each weakness a named limit', async () => {
      writeFileSync(join(home, 'config.json'), '{"fake":true}');
      writeFileSync(join(home, 'secrets.key'), 'FAKE');
      process.env['DATABASE_URL'] =
        `postgres://nodalai:${LEGACY_PG_PASSWORD}@127.0.0.1:25432/nodalai`;
      const { status, received } = await probeWith();
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
      expect(codes(status)).toEqual([
        'SANDBOX_EGRESS_OPEN',
        'SANDBOX_NODAL_SECRETS_READABLE',
        'SANDBOX_DATABASE_PASSWORD_KNOWN',
        'SANDBOX_DATA_DIR_NEW_CHILD',
        'SANDBOX_NETWORK_LOCAL_OPEN',
        'SANDBOX_NETWORK_INTERNET_PROXY_ONLY',
      ]);
      const limits = status.state === 'available' ? (status.limits ?? []) : [];
      expect(limits[0]).toMatch(
        /^SANDBOX_EGRESS_OPEN: a direct connection from the container to an internet address \(192\.0\.2\.1:9\) was not refused by the container's filter, so a command could reach the internet without the sandbox proxy \(the container's connect: exit (8: no answer in 5 s|7: E[A-Z]+)\)$/,
      );
      expect(limits[1]).toBe(
        `SANDBOX_NODAL_SECRETS_READABLE: a command in the container read ${join(home, 'config.json')} and ${join(home, 'secrets.key')}, which hold what proves a caller to Nodal; Nodal's data folder is not refused on this machine`,
      );
      expect(received).toHaveLength(1);
    }, 120_000);

    it('a machine with no route to the internet (offline at start): available, the limit SANDBOX_EGRESS_UNVERIFIED says what was seen', async () => {
      const { status } = await probeWith({ offline: true });
      expect(status, JSON.stringify(status)).toMatchObject({ state: 'available' });
      expect(codes(status)).toEqual([
        'SANDBOX_EGRESS_UNVERIFIED',
        'SANDBOX_DATA_DIR_NEW_CHILD',
        'SANDBOX_NETWORK_LOCAL_OPEN',
        'SANDBOX_NETWORK_INTERNET_PROXY_ONLY',
      ]);
      expect(status.state === 'available' && status.limits?.[0]).toBe(
        "SANDBOX_EGRESS_UNVERIFIED: the check that the container cannot reach the internet directly did not measure the filter (the container's connect to 192.0.2.1:9: exit 7: ENETUNREACH)",
      );
    }, 120_000);

    it('a server started in the container cannot be reached from this machine: available, the limit SANDBOX_NETWORK_SERVER_SAME_JOB with what was seen; reached: no such limit (the case above)', async () => {
      const { status } = await probeWith({ ingressRefused: true });
      expect(status, JSON.stringify(status)).toMatchObject({ state: 'available' });
      const limits = status.state === 'available' ? (status.limits ?? []) : [];
      expect(codes(status)).toEqual([
        'SANDBOX_EGRESS_OPEN',
        'SANDBOX_DATA_DIR_NEW_CHILD',
        'SANDBOX_NETWORK_LOCAL_OPEN',
        'SANDBOX_NETWORK_INTERNET_PROXY_ONLY',
        'SANDBOX_NETWORK_SERVER_SAME_JOB',
      ]);
      expect(limits[4]).toMatch(
        /^SANDBOX_NETWORK_SERVER_SAME_JOB: a server a confined command starts is reached by the later commands of the same job, not from outside its container: a connection from this machine to a listener in the container got (ECONNREFUSED|no answer in 1500 ms), so a browser on this computer cannot open it$/,
      );
    }, 120_000);

    it('the proxy cannot be reached from the container: still unavailable, SANDBOX_PROXY_UNREACHABLE (the container cannot do its work)', async () => {
      const port = await closedLocalPort();
      const { status } = await probeWith({}, `http://127.0.0.1:${port}`);
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'unavailable',
        code: 'SANDBOX_PROXY_UNREACHABLE',
      });
      expect(status.state === 'unavailable' && status.reason).toMatch(
        new RegExp(
          `^the sandbox proxy at http://127\\.0\\.0\\.1:${port}/ is not reachable from the container on this Windows build \\(the container's connect: exit 7: ECONNREFUSED\\)$`,
        ),
      );
    }, 120_000);
  },
);

describe('mxcBackend — palier d’isolation (tous systèmes)', () => {
  it('un palier autre que base-container : indisponible, le palier et les avertissements de MXC cités, aucune commande lancée', async () => {
    let spawned = 0;
    // Ce que le runner Windows Server 2025 de GitHub a répondu le 14/10.
    const warning =
      'BaseContainer tier not selected, and AppContainer + BFS is not compiled into this binary; falling back to AppContainer + DACL';
    const sdk = {
      getPlatformSupport: () => ({
        isSupported: true,
        reason: '',
        availableMethods: ['processcontainer', 'hyperlight'],
        isolationTier: 'appcontainer-dacl',
        isolationWarnings: [warning],
      }),
      spawn: () => {
        spawned++;
        throw new Error('must not be called');
      },
    };
    const backend = mxcBackend(() => Promise.resolve(sdk as never));
    expect(await backend.probe(...NOT_ABANDONED)).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      reason: `isolationTier=appcontainer-dacl | ${warning}`,
    });
    expect(spawned).toBe(0);
  });
});

describe('mxcBackend — palier que la sonde du SDK n’a pas pu lire (tous systèmes)', () => {
  it('sans `isolationTier` : indisponible, le palier dit `unknown`, aucune commande lancée', async () => {
    let spawned = 0;
    // `wxc-exec --probe` en échec ou en délai : le SDK laisse le champ absent.
    const sdk = {
      getPlatformSupport: () => ({
        isSupported: true,
        reason: '',
        availableMethods: ['processcontainer'],
      }),
      spawn: () => {
        spawned++;
        throw new Error('must not be called');
      },
    };
    const backend = mxcBackend(() => Promise.resolve(sdk as never));
    expect(await backend.probe(...NOT_ABANDONED)).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      reason: `isolationTier=${tierLabel(undefined)}`,
    });
    expect(spawned).toBe(0);
  });
});

describe('mxcErrorText — une erreur du SDK dit quoi ET que faire (tous systèmes)', () => {
  it('la remédiation de MXC suit le message ; sans remédiation, `code: message` seul', () => {
    // Les champs d'un `MxcError` levé par le SDK 1.0.0 sur un Node trop ancien
    // (dist/bindings/streaming.js, ensureSupportedNodeVersion).
    expect(
      mxcErrorText({
        code: 'backend_unavailable',
        message:
          'native stdio on Windows requires Node.js 24.21.0 or newer within Node.js 24, or Node.js 26.8.0 or newer; current version is 26.4.0',
        remediation:
          'Use Node.js 24.21.0 or newer within Node.js 24, or Node.js 26.8.0 or newer on Windows.',
      }),
    ).toBe(
      'backend_unavailable: native stdio on Windows requires Node.js 24.21.0 or newer within Node.js 24, or Node.js 26.8.0 or newer; current version is 26.4.0. Use Node.js 24.21.0 or newer within Node.js 24, or Node.js 26.8.0 or newer on Windows.',
    );
    expect(mxcErrorText({ code: 'policy_validation', message: 'missing LOCALAPPDATA' })).toBe(
      'policy_validation: missing LOCALAPPDATA',
    );
    expect(mxcErrorText(new Error('plain'))).toBe('plain');
  });
});

// Le palier que MXC choisit sur CETTE machine (mxc-tier.ts) : base-container
// (Windows 11 récent) se confine ; les autres se disent indisponibles (voir la
// sonde), et un palier que la sonde du SDK n'a pas pu lire se dit `unknown`.
const isWindows = process.platform === 'win32';

describe.runIf(isWindows && tier !== 'base-container')(
  'mxcBackend — le vrai MXC, palier autre que base-container (Windows Server, Windows plus ancien)',
  () => {
    it('la sonde dit SANDBOX_PLATFORM_UNSUPPORTED et cite le palier, sans lancer de commande', async () => {
      const status = await mxcBackend().probe(...NOT_ABANDONED);
      expect(status.state).toBe('unavailable');
      expect(status.state === 'unavailable' && status.code).toBe('SANDBOX_PLATFORM_UNSUPPORTED');
      expect(status.state === 'unavailable' && status.reason).toMatch(
        new RegExp(`^isolationTier=${tierLabel(tier)}`),
      );
    });
  },
);

describe.runIf(realMxc)(
  'mxcBackend — le vrai MXC, palier base-container (Windows only: MXC is the Windows backend of #628)',
  () => {
    // Les ports de Nodal que le régime proxy refuse (nodalDeniedEndpoints) sont
    // fournis globalement par le setupFile de test-kit (#628, P2-3).

    // Le proxy côté hôte est-il joignable depuis le conteneur sur CE build ?
    // La capacité `ingressHostLoopbackAllow` ne le dit pas : elle le prédisait
    // sur deux machines mesurées (26200.9711, la machine de Quentin : oui ;
    // 26200.9457, windows-11-arm : non), et une TROISIÈME l'a démentie le
    // 22/10 (windows-11-arm 20261018, 26200.9711 Enterprise arm64 : la capacité
    // est là, le `connect` du conteneur reçoit ETIMEDOUT, le paquet est jeté).
    // La mesure se fait donc par un TÉMOIN : le même backend, la même sonde,
    // mais le « proxy » est un simple écouteur TCP que le test démarre sur la
    // boucle locale. Témoin joignable : la machine laisse passer, alors le
    // proxy de Nodal DOIT l'être aussi, et son refus est une régression de
    // Nodal (rouge). Témoin injoignable : la machine jette les paquets du
    // conteneur vers la boucle locale de l'hôte ; le produit doit alors le dire
    // (`SANDBOX_PROXY_UNREACHABLE`, assertion réelle) et le contrat `available`
    // ne se prouve pas ici : le test est SAUTÉ en le disant.
    const controlStatus = async (): Promise<SandboxStatus> => {
      const listener = createServer((socket) => {
        // The probe's client leaves as soon as it is connected: a reset is its way out.
        socket.on('error', () => undefined);
        socket.end();
      });
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const { port } = listener.address() as AddressInfo;
      try {
        return await mxcBackend(undefined, 'proxy', {}, () =>
          Promise.resolve({
            url: `http://127.0.0.1:${port}`,
            refusedCount: () => 0,
            close: () => Promise.resolve(),
          }),
        ).probe(...NOT_ABANDONED);
      } finally {
        listener.close();
      }
    };

    it('régime proxy (produit) : `available` avec ses limites nommées si la machine laisse le conteneur joindre l’hôte ; sinon SANDBOX_PROXY_UNREACHABLE', async (ctx) => {
      const control = await controlStatus();
      const status = await mxcBackend().probe(...NOT_ABANDONED);
      if (control.state === 'unavailable') {
        // Le témoin n'est injoignable que par la machine : tout autre refus
        // (conteneur qui ne s'ouvre pas, palier) est un autre défaut, rouge.
        expect(control, JSON.stringify(control)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_PROXY_UNREACHABLE',
        });
        expect(status, JSON.stringify(status)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_PROXY_UNREACHABLE',
        });
        realMxcPreconditionMissing(
          ctx,
          'this machine drops the packets of a container to the host loopback ' +
            `(control listener: ${control.reason}) (Nodal's proxy: ${status.state === 'unavailable' ? status.reason : status.state}); the available contract of the proxy regime cannot be proven here`,
        );
        return;
      }
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
      const codes = (status.state === 'available' ? (status.limits ?? []) : []).map(
        (l) => l.split(':')[0],
      );
      // The server limit is MEASURED, and depends on the machine (#1243):
      // Windows 10.0.26200 arm64 lets a program outside the container reach a
      // listener in it, 26300.10251 x64 does not. Whichever it is, the probe
      // says it, and never says it could not measure it on a working machine.
      // sandbox-proxy-windows.test.ts checks the limit against the direct
      // measurement.
      expect(codes.slice(0, 3)).toEqual([
        'SANDBOX_DATA_DIR_NEW_CHILD',
        'SANDBOX_NETWORK_LOCAL_OPEN',
        'SANDBOX_NETWORK_INTERNET_PROXY_ONLY',
      ]);
      expect([[], ['SANDBOX_NETWORK_SERVER_SAME_JOB']].map((t) => JSON.stringify(t))).toContain(
        JSON.stringify(codes.slice(3)),
      );
    }, 240_000);

    it('régime deny-all (valeur de test de la CI) : `available`, aucun réseau, aucune limite réseau à dire (seule celle du dossier de données)', async () => {
      const status = await mxcBackend(undefined, 'deny-all').probe(...NOT_ABANDONED);
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
      const codes = (status.state === 'available' ? (status.limits ?? []) : []).map(
        (l) => l.split(':')[0],
      );
      expect(codes).toEqual(['SANDBOX_DATA_DIR_NEW_CHILD']);
    }, 120_000);

    it('un conteneur que MXC refuse d’ouvrir lève SandboxStartError avec SA raison (ici : LOCALAPPDATA absent)', async () => {
      const env = { SYSTEMROOT: process.env['SYSTEMROOT'], PATH: process.env['PATH'] };
      const error = await mxcBackend()
        .openContainer([], env)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(SandboxStartError);
      expect((error as SandboxStartError).message).toMatch(
        /^SANDBOX_START_FAILED: policy_validation: .*LOCALAPPDATA/,
      );
    });
  },
);

// Le Node de CE processus est-il dans la plage que MXC exige sous Windows
// (`>=24.21.0 <25 || >=26.8.0`, @microsoft/mxc-sdk 1.0.0
// dist/bindings/native-stdio.js) ? Les engines de Nodal disent `>=24` : un
// utilisateur sous 24.0 à 24.20, ou sous 26.0 à 26.7, est un cas réel.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const nodeInMxcRange = (major === 24 && minor >= 21) || (major === 26 && minor >= 8) || major > 26;

describe.runIf(realMxc && !nodeInMxcRange)(
  'mxcBackend — le Node de l’utilisateur est trop ancien pour le SDK (Windows, palier base-container)',
  () => {
    // D5 : le courtier tourne sur le Node DÉDIÉ que Nodal télécharge, pas sur
    // celui de l'utilisateur. Donc le bac à sable est DISPONIBLE même ici, où
    // `process.versions.node` est trop ancien pour les flux natifs du SDK.
    it('le bac à sable est `available` via le Node dédié du courtier', async () => {
      const status = await mxcBackend().probe(...NOT_ABANDONED);
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
    }, 120_000);

    // Et la preuve que c'est bien le Node dédié qui sauve : forcé sur le Node
    // de l'utilisateur, le même backend échoue, en nommant les versions.
    it('forcé sur le Node de l’utilisateur, il échoue et nomme les versions requises', async () => {
      const status = await mxcBackend(undefined, undefined, process.execPath).probe(
        ...NOT_ABANDONED,
      );
      expect(status.state).toBe('unavailable');
      if (status.state !== 'unavailable') return;
      expect(status.code).toBe('SANDBOX_SELF_TEST_FAILED');
      expect(status.reason).toContain(`current version is ${process.versions.node}`);
      expect(status.reason).toMatch(/requires Node\.js 24\.21\.0 .*26\.8\.0/);
      expect(status.reason).toMatch(
        /\. Use Node\.js 24\.21\.0 or newer within Node\.js 24, or Node\.js 26\.8\.0 or newer on Windows\.$/,
      );
    });
  },
);

// Le vrai SDK dont la sonde native échoue (`forceUnreadableProbe`, mxc-tier.ts).
// Le SDK ne le dit pas : il laisse `isolationTier` absent et GARDE cette
// réponse. CI Windows, run 39796089254, 1re tentative : c'est ce que trois
// suites ont lu, et le produit a répondu `unknown` là où elles attendaient
// `undefined`. Rien n'est ouvert : la sonde s'arrête avant le conteneur. La
// sonde du PRODUIT dit `unknown` ; c'est la suite qui lit le palier (mxc-tier.ts)
// qui échoue, et ne se saute pas (mxc-tier.test.ts).
describe.runIf(isWindows)(
  'mxcBackend — le vrai SDK dont la sonde native échoue : palier illisible, dit tel quel (Windows)',
  () => {
    it('le SDK laisse le palier absent, et la sonde du produit dit SANDBOX_PLATFORM_UNSUPPORTED, `isolationTier=unknown`', async () => {
      const restore = await forceUnreadableProbe();
      try {
        expect((await import('@microsoft/mxc-sdk/v1')).getPlatformSupport().isolationTier).toBe(
          undefined,
        );
        const status = await mxcBackend().probe(...NOT_ABANDONED);
        expect(status).toEqual({
          state: 'unavailable',
          code: 'SANDBOX_PLATFORM_UNSUPPORTED',
          reason: `isolationTier=${tierLabel(undefined)}`,
        });
      } finally {
        restore();
      }
    });
  },
);
