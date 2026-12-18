// windows-mxc.test.ts — le backend MXC, sondé et démarré pour de vrai.

import { describe, it, expect } from 'vitest';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { forceUnreadableProbe, tier, tierLabel } from './mxc-tier';
import {
  hostLoopbackFilterCheck,
  mxcBackend,
  MXC_BACKEND_NAME,
  MXC_SDK_FROM,
  networkSetup,
  observedOutcome,
} from '../windows-mxc';
import type { NodalProxy } from '../proxy';
import type { SandboxStatus } from '../types';
import { mxcErrorText } from '../mxc-broker';
import { SandboxStartError } from '../types';

describe('mxcBackend — SDK absent (tous systèmes)', () => {
  it('la sonde dit SANDBOX_BACKEND_MISSING avec la raison du chargement ; un démarrage est refusé', async () => {
    const backend = mxcBackend(() =>
      Promise.reject(new Error("Cannot find package '@microsoft/mxc-sdk'")),
    );
    expect(await backend.probe()).toEqual({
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

describe('networkSetup — what MXC is told per regime (tous systèmes)', () => {
  // The control listener of the real-MXC test below shares this configuration
  // with the product, so a break here would hide inside both: this is the
  // assertion that sees it.
  // Nodal's proxy is held by the runner, an ordinary process: it has no package
  // family name and no AppContainer profile, so it cannot be named as an
  // `allowedProxyPeer`. The form Microsoft documents for such a proxy is no
  // peer and the host loopback opened, the container's filter keeping it to
  // the proxy's address and port (#1243).
  it('proxy: egress denied, the host loopback opened for the proxy url, and NO proxy peer named', () => {
    const setup = networkSetup('proxy', 'http://127.0.0.1:4242');
    expect(setup).toEqual({
      network: {
        egress: { default: 'deny' },
        ingress: { default: 'allow', hostLoopback: 'allow' },
        runtimeConfig: { networkProxy: 'http://127.0.0.1:4242' },
      },
      extraEnv: { NODE_USE_ENV_PROXY: '1' },
    });
    expect(JSON.stringify(setup)).not.toContain('allowedProxyPeer');
  });

  it('deny-all: no proxy, no host loopback, no network', () => {
    const setup = networkSetup('deny-all', null);
    expect(setup).toEqual({ network: { egress: { default: 'deny' } }, extraEnv: {} });
  });
});

describe('hostLoopbackFilterCheck — the container may reach the proxy, never another host loopback listener (tous systèmes) @cap:executer-une-commande/moteur', () => {
  // A fake "container" runs the check's command where it is told to. The port
  // the check listens on is read from the command itself: the listener is the
  // check's own, never one the test sets up.
  const portOf = (command: string): number => {
    const m = /connect\((\d+),'127\.0\.0\.1'\)/.exec(command);
    if (!m) throw new Error(`no port in ${command}`);
    return Number(m[1]);
  };
  // Is something still listening there, once the check is over?
  const stillListening = (port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const s = connect(port, '127.0.0.1');
      s.on('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });

  it('a container whose direct connection reaches the listener: unavailable, SANDBOX_HOST_LOOPBACK_OPEN, what was measured said; the listener closed', async () => {
    let port = 0;
    // An unconfined "container": the command's connect really reaches the
    // host listener, as it would where the container's filter does not hold.
    const status = await hostLoopbackFilterCheck(async (command) => {
      port = portOf(command);
      await new Promise<void>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => {
          s.end();
          resolve();
        });
        s.on('error', reject);
      });
      return { end: { kind: 'exit', exitCode: 0 }, stderr: '' };
    });
    expect(status).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_HOST_LOOPBACK_OPEN',
      reason: `a listener on the host loopback that is not the sandbox proxy (127.0.0.1:${port}) was reached by a direct connection from the container, so Nodal's own ports would be too (the container's connect: exit 0; connections the listener accepted: 1)`,
    });
    expect(await stillListening(port)).toBe(false);
  });

  it('a connection the listener accepted counts even if the command then failed', async () => {
    let port = 0;
    const status = await hostLoopbackFilterCheck(async (command) => {
      port = portOf(command);
      await new Promise<void>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => {
          s.end();
          resolve();
        });
        s.on('error', reject);
      });
      // Give the host side the time to accept before the "command" ends.
      await new Promise((r) => setTimeout(r, 50));
      return { end: { kind: 'exit', exitCode: 7 }, stderr: 'ECONNRESET' };
    });
    expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_HOST_LOOPBACK_OPEN' });
    expect(await stillListening(port)).toBe(false);
  });

  it.each([
    [7, 'EACCES'],
    [7, 'ETIMEDOUT'],
    [8, 'no answer in 5 s'],
  ])(
    'a direct connection refused by the container (exit %i: %s): the filter holds, the check passes; the listener closed',
    async (exitCode, stderr) => {
      let port = 0;
      const status = await hostLoopbackFilterCheck((command) => {
        port = portOf(command);
        return Promise.resolve({ end: { kind: 'exit', exitCode }, stderr });
      });
      expect(status).toBeNull();
      expect(await stillListening(port)).toBe(false);
    },
  );

  it('a check that did not run (the command crashed): unavailable, never assumed closed', async () => {
    const status = await hostLoopbackFilterCheck(() =>
      Promise.resolve({ end: { kind: 'exit', exitCode: 1 }, stderr: 'SyntaxError: x' }),
    );
    expect(status).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_SELF_TEST_FAILED',
      reason:
        "the check that the host loopback is closed to the container, except for the sandbox proxy, did not run (the container's connect: exit 1: SyntaxError: x)",
    });
  });

  it('a container that fails to run the command: the error goes up, the listener closed', async () => {
    let port = 0;
    await expect(
      hostLoopbackFilterCheck((command) => {
        port = portOf(command);
        return Promise.reject(new Error('container died'));
      }),
    ).rejects.toThrow('container died');
    expect(await stillListening(port)).toBe(false);
  });
});

/**
 * A fake `@microsoft/mxc-sdk`, resolved by the REAL broker script from
 * `sdkFrom` (the motif of mxc-broker.test.ts). Its `spawn` writes the request
 * it RECEIVED, one JSON line each, then either refuses it as MXC does before
 * creating a container (`refuse`), or runs it with no confinement at all
 * (`run`): a machine whose loopback is wide open.
 */
function fakeSdk(mode: 'refuse' | 'run'): {
  sdkFrom: string;
  load: () => Promise<never>;
  received: () => Array<Record<string, unknown>>;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-fake-mxc-'));
  const sdkDir = join(dir, 'node_modules', '@microsoft', 'mxc-sdk');
  mkdirSync(sdkDir, { recursive: true });
  const record = join(dir, 'received.ndjson');
  writeFileSync(
    join(sdkDir, 'package.json'),
    JSON.stringify({ name: '@microsoft/mxc-sdk', exports: { './v1': './v1.mjs' } }),
  );
  const refuse = `throw Object.assign(new Error(${JSON.stringify(REFUSAL.message)}), { code: ${JSON.stringify(REFUSAL.code)}, remediation: ${JSON.stringify(REFUSAL.remediation)} });`;
  // `run`: the request's command is `"<node>" "<job host>"`, launched as is,
  // without a shell, so that killing the "container" kills the host.
  const run = `const argv = [...request.command.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const c = spawnChild(argv[0], argv.slice(1), { cwd: request.workingDirectory, env: request.environment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  await new Promise((res, rej) => { c.once('spawn', res); c.once('error', rej); });
  const exited = new Promise((r) => c.once('exit', (code) => r({ exitCode: code })));
  return { id: c.pid, standardInput: c.stdin, standardOutput: c.stdout, standardError: c.stderr, wait: () => exited, kill() { c.kill(); }, dispose() {} };`;
  writeFileSync(
    join(sdkDir, 'v1.mjs'),
    `import { spawn as spawnChild } from 'node:child_process';
import { appendFileSync } from 'node:fs';
export function getPlatformSupport() { return { isSupported: true, reason: '', availableMethods: ['processcontainer'], isolationTier: 'base-container' }; }
export async function spawn(request) {
  appendFileSync(${JSON.stringify(record)}, JSON.stringify(request) + '\\n');
  ${mode === 'refuse' ? refuse : run}
}
`,
  );
  return {
    sdkFrom: join(dir, 'x.js'),
    load: () => import(pathToFileURL(join(sdkDir, 'v1.mjs')).href) as Promise<never>,
    received: () =>
      existsSync(record)
        ? readFileSync(record, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [],
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* laissé au nettoyage de l'OS */
      }
    },
  };
}

/** An MXC refusal before any container exists (illustrative words, quoted as data). */
const REFUSAL = {
  code: 'policy_validation',
  message: 'ingress.hostLoopback is not supported by this version of Windows',
  remediation: 'Update Windows.',
};

/** A host-side "proxy" that is a bare TCP listener: what the machine lets through, without Nodal's proxy. */
async function bareProxy(): Promise<{ url: string; close: () => void }> {
  const listener = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.end();
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => listener.close() };
}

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

  it('proxy: MXC receives egress deny, the host loopback opened, the proxy url, NO proxy peer; its refusal is the probe answer, quoted', async () => {
    const sdk = fakeSdk('refuse');
    try {
      const status = await mxcBackend(
        sdk.load,
        'proxy',
        process.execPath,
        fixedProxy,
        sdk.sdkFrom,
      ).probe();
      // A machine that cannot hold this form: MXC refuses before any
      // container exists, and the sandbox says so with MXC's own words.
      expect(status).toEqual({
        state: 'unavailable',
        code: 'SANDBOX_SELF_TEST_FAILED',
        reason: mxcErrorText(REFUSAL),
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
        runtimeConfig: { networkProxy: proxyUrl },
      });
      expect(request['environment']).toEqual({ ...probeEnvironment(), NODE_USE_ENV_PROXY: '1' });
      expect(request['inheritDefaultEnvironment']).toBe(false);
      expect(request['ui']).toEqual({ disable: false });
      expect(request['command']).toMatch(/^".+" ".+job-host-[0-9a-f]{16}\.cjs"$/);
      expect((request['filesystem'] as { readwritePaths: unknown }).readwritePaths).toEqual([]);
      expect(JSON.stringify(request)).not.toContain('allowedProxyPeer');
    } finally {
      sdk.cleanup();
    }
  }, 60_000);

  it('deny-all: MXC receives egress deny and nothing else on the network, no proxy variable (unchanged)', async () => {
    const sdk = fakeSdk('refuse');
    try {
      const status = await mxcBackend(
        sdk.load,
        'deny-all',
        process.execPath,
        fixedProxy,
        sdk.sdkFrom,
      ).probe();
      expect(status).toEqual({
        state: 'unavailable',
        code: 'SANDBOX_SELF_TEST_FAILED',
        reason: mxcErrorText(REFUSAL),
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
  'mxcBackend — a machine whose host loopback is wide open: the probe refuses it (Windows) @cap:executer-une-commande/moteur',
  () => {
    it('the proxy answers AND another host loopback listener answers: unavailable, SANDBOX_HOST_LOOPBACK_OPEN', async () => {
      const sdk = fakeSdk('run');
      const proxy = await bareProxy();
      try {
        const status = await mxcBackend(
          sdk.load,
          'proxy',
          process.execPath,
          () =>
            Promise.resolve({
              url: proxy.url,
              refusedCount: () => 0,
              close: () => Promise.resolve(),
            }),
          sdk.sdkFrom,
        ).probe();
        expect(status, JSON.stringify(status)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_HOST_LOOPBACK_OPEN',
        });
        expect(status.state === 'unavailable' && status.reason).toMatch(
          /^a listener on the host loopback that is not the sandbox proxy \(127\.0\.0\.1:\d+\) was reached by a direct connection from the container, so Nodal's own ports would be too \(the container's connect: exit 0; connections the listener accepted: 1\)$/,
        );
        expect(sdk.received()).toHaveLength(1);
      } finally {
        proxy.close();
        sdk.cleanup();
      }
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
    expect(await backend.probe()).toEqual({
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
    expect(await backend.probe()).toEqual({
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
      const status = await mxcBackend().probe();
      expect(status.state).toBe('unavailable');
      expect(status.state === 'unavailable' && status.code).toBe('SANDBOX_PLATFORM_UNSUPPORTED');
      expect(status.state === 'unavailable' && status.reason).toMatch(
        new RegExp(`^isolationTier=${tierLabel(tier)}`),
      );
    });
  },
);

describe.runIf(isWindows && tier === 'base-container')(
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
        ).probe();
      } finally {
        listener.close();
      }
    };

    it('régime proxy (produit) : `available` avec la limite raw-TCP si la machine laisse le conteneur joindre l’hôte ; sinon SANDBOX_PROXY_UNREACHABLE', async (ctx) => {
      const control = await controlStatus();
      const status = await mxcBackend().probe();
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
        const missing =
          'precondition missing: this machine drops the packets of a container to the host loopback ' +
          `(control listener: ${control.reason}) (Nodal's proxy: ${status.state === 'unavailable' ? status.reason : status.state}); the available contract of the proxy regime cannot be proven here`;
        // The default reporter does not print a skip note: the log must say it.
        console.warn(`SKIPPED régime proxy: ${missing}`);
        ctx.skip(missing);
        return;
      }
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
      const codes = (status.state === 'available' ? (status.limits ?? []) : []).map(
        (l) => l.split(':')[0],
      );
      expect(codes).toEqual([
        'SANDBOX_DATA_DIR_NEW_CHILD',
        'SANDBOX_NETWORK_RAW_TCP_LOCAL',
        'SANDBOX_NETWORK_SERVER_UNREACHABLE',
      ]);
    }, 240_000);

    it('régime deny-all (valeur de test de la CI) : `available`, aucun réseau, aucune limite réseau à dire (seule celle du dossier de données)', async () => {
      const status = await mxcBackend(undefined, 'deny-all').probe();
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

describe.runIf(isWindows && tier === 'base-container' && !nodeInMxcRange)(
  'mxcBackend — le Node de l’utilisateur est trop ancien pour le SDK (Windows, palier base-container)',
  () => {
    // D5 : le courtier tourne sur le Node DÉDIÉ que Nodal télécharge, pas sur
    // celui de l'utilisateur. Donc le bac à sable est DISPONIBLE même ici, où
    // `process.versions.node` est trop ancien pour les flux natifs du SDK.
    it('le bac à sable est `available` via le Node dédié du courtier', async () => {
      const status = await mxcBackend().probe();
      expect(status, JSON.stringify(status)).toMatchObject({
        state: 'available',
        backend: MXC_BACKEND_NAME,
      });
    }, 120_000);

    // Et la preuve que c'est bien le Node dédié qui sauve : forcé sur le Node
    // de l'utilisateur, le même backend échoue, en nommant les versions.
    it('forcé sur le Node de l’utilisateur, il échoue et nomme les versions requises', async () => {
      const status = await mxcBackend(undefined, undefined, process.execPath).probe();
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
        const status = await mxcBackend().probe();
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
