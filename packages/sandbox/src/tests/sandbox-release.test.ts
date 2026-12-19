// sandbox-release.test.ts — un bac à sable INDISPONIBLE ne retient plus rien
// (#1243, relecture de #1249, passe 4).
//
// Quel que soit le code de l'état indisponible (l'échéance de la sonde, un
// refus de MXC, un proxy que le conteneur ne joint pas), `createSandbox` fait
// relâcher au backend tout ce qu'il tient : le courtier est arrêté (par sa
// poignée s'il est figé), le proxy ne répond plus, et un processus Node qui
// n'a rien d'autre à faire se termine seul.
//
// Le courtier est le VRAI (mxc-broker.ts), qui charge le faux SDK de test-kit ;
// le proxy est le VRAI proxy de Nodal. Les assertions portent sur la machine :
// le processus du courtier (tenu par une veille) mort, le port du proxy qui
// refuse, un processus enfant qui finit sans `process.exit`.

import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closedLocalPort, fakeMxcSdk, mustDie } from '@nodal-agents/test-kit';
import { createSandbox } from '../status';
import { mxcBackend } from '../windows-mxc';
import { startNodalProxy, type NodalProxy } from '../proxy';
import { SandboxStartError } from '../types';

/** Le port de `url` refuse-t-il une connexion ? Relu jusqu'à `ms`, la relâche n'étant pas attendue par l'état. */
async function refusesWithin(url: string, ms: number): Promise<boolean> {
  const port = Number(new URL(url).port);
  const started = Date.now();
  for (;;) {
    const answer = await new Promise<'refused' | 'open'>((done) => {
      const s = connect(port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        done('open');
      });
      s.once('error', () => done('refused'));
    });
    if (answer === 'refused') return true;
    if (Date.now() - started >= ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const AFTER = 'the release of an unavailable sandbox';

describe('an unavailable sandbox holds nothing anymore: its broker stopped, its proxy closed (#1243, tous systèmes) @cap:executer-une-commande/moteur', () => {
  it('the broker never answers the opening of the probe container: SANDBOX_PROBE_TIMEOUT, then the broker is stopped through its handle and the proxy refuses', async () => {
    const sdk = fakeMxcSdk('silent');
    let relay: NodalProxy | undefined;
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    let backend: ReturnType<typeof mxcBackend> | undefined;
    try {
      const status = await createSandbox(
        (backend = mxcBackend(
          sdk.load,
          'proxy',
          process.execPath,
          async () => (relay = await startNodalProxy([])),
          sdk.sdkFrom,
        )),
        { log: (code, fields) => logged.push({ code, fields }), deadlineMs: 5_000 },
      ).status();
      expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_PROBE_TIMEOUT' });
      const { brokers } = await sdk.held();
      expect(brokers, 'the broker received the opening').toHaveLength(1);
      await mustDie(brokers[0]!, 'the broker that never answered', AFTER);
      expect(relay, 'the proxy was started').toBeDefined();
      expect(await refusesWithin(relay!.url, 5_000)).toBe(true);
      await backend.release(() => undefined);
      // The stop through its handle is a fact, said once by the release.
      expect(logged.map((l) => l.code)).toEqual(['SANDBOX_UNAVAILABLE', 'SANDBOX_RELEASE_FAILED']);
      expect(logged[1]!.fields).toEqual({
        remaining: [
          'the sandbox broker: SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its 4 s grace and was stopped through its handle',
        ],
      });
    } finally {
      await sdk.stop();
      await relay?.close();
      sdk.cleanup();
    }
  }, 60_000);

  it('MXC refuses the container, no deadline involved: unavailable, then the broker has ended and the proxy refuses', async () => {
    const sdk = fakeMxcSdk('refuse');
    let relay: NodalProxy | undefined;
    const logged: string[] = [];
    try {
      const status = await createSandbox(
        mxcBackend(
          sdk.load,
          'proxy',
          process.execPath,
          async () => (relay = await startNodalProxy([])),
          sdk.sdkFrom,
        ),
        { log: (code) => logged.push(code) },
      ).status();
      expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_SELF_TEST_FAILED' });
      const { brokers } = await sdk.held();
      expect(brokers).toHaveLength(1);
      await mustDie(brokers[0]!, 'the broker of a refused container', AFTER);
      expect(await refusesWithin(relay!.url, 5_000)).toBe(true);
      expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
    } finally {
      await sdk.stop();
      await relay?.close();
      sdk.cleanup();
    }
  }, 60_000);

  it('a released backend opens no container anymore, and says why', async () => {
    const sdk = fakeMxcSdk('refuse');
    try {
      const backend = mxcBackend(sdk.load, 'deny-all', process.execPath, undefined, sdk.sdkFrom);
      await backend.release(() => undefined);
      await expect(backend.openContainer([], {})).rejects.toThrow(
        /SANDBOX_RELEASED: the sandbox is unavailable for this process/,
      );
      expect(sdk.received()).toEqual([]);
    } finally {
      await sdk.stop();
      sdk.cleanup();
    }
  });

  // La preuve directe : un processus qui crée le bac à sable, lit son état
  // indisponible, et n'a plus rien à faire, se termine SEUL. Rien du bac à
  // sable (courtier, proxy, minuteur, demande en attente) ne le retient.
  it.each([
    ['silent', 'SANDBOX_PROBE_TIMEOUT'],
    ['refuse', 'SANDBOX_SELF_TEST_FAILED'],
  ] as const)(
    'a Node process whose sandbox is unavailable (%s broker) ends by itself, without process.exit',
    async (mode, code) => {
      const sdk = fakeMxcSdk(mode);
      const dir = mkdtempSync(join(tmpdir(), 'nodal-release-'));
      const here = dirname(fileURLToPath(import.meta.url));
      const tsx = resolve(here, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const script = join(dir, 'unavailable.mts');
      const sdkModule = pathToFileURL(
        join(dirname(sdk.sdkFrom), 'node_modules', '@microsoft', 'mxc-sdk', 'v1.mjs'),
      ).href;
      writeFileSync(
        script,
        [
          `import { createSandbox, mxcBackend, startNodalProxy } from ${JSON.stringify(pathToFileURL(resolve(here, '..', 'index.ts')).href)};`,
          `const sandbox = createSandbox(`,
          `  mxcBackend(() => import(${JSON.stringify(sdkModule)}), 'proxy', process.execPath, () => startNodalProxy([]), ${JSON.stringify(sdk.sdkFrom)}),`,
          `  { deadlineMs: 3000, log: (code, fields) => console.log(JSON.stringify({ code, fields })) },`,
          `);`,
          `console.log(JSON.stringify({ status: await sandbox.status() }));`,
        ].join('\n'),
      );
      const child = spawn(process.execPath, [tsx, script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
      let said = '';
      child.stdout?.on('data', (d: Buffer) => (said += String(d)));
      child.stderr?.on('data', (d: Buffer) => (said += String(d)));
      try {
        const ended = await new Promise<number | null | 'still running'>((done) => {
          const t = setTimeout(() => done('still running'), 40_000);
          child.once('exit', (c) => {
            clearTimeout(t);
            done(c);
          });
        });
        expect(ended, `the process did not end by itself: ${said}`).toBe(0);
        expect(said).toContain(`"code":"${code}"`);
        expect(said).not.toContain('SANDBOX_RELEASE_FAILED');
        expect(said).not.toContain('SANDBOX_PROBE_CLEANUP_FAILED');
      } finally {
        // Ce que le test tient : l'enfant par sa poignée, le courtier par la veille du faux.
        child.kill();
        await sdk.stop();
        rmSync(dir, { recursive: true, force: true });
        sdk.cleanup();
      }
    },
    60_000,
  );
});

describe('the release meets each thing the sandbox may have in progress (#1243, tous systèmes) @cap:executer-une-commande/moteur', () => {
  it("a download of the broker's Node in progress: the release stops it, nothing is written", async () => {
    const sdk = fakeMxcSdk('refuse');
    let downloadSignal: AbortSignal | undefined;
    try {
      const backend = mxcBackend(
        sdk.load,
        'deny-all',
        {
          distBaseUrl: 'https://example.test/dist/',
          expectedSha256: '0'.repeat(64),
          fetchBytes: (_url, signal) => {
            downloadSignal = signal;
            return new Promise<Uint8Array>((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason)),
            );
          },
        },
        undefined,
        sdk.sdkFrom,
      );
      const status = await createSandbox(backend, {
        log: () => undefined,
        deadlineMs: 1_000,
      }).status();
      expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_PROBE_TIMEOUT' });
      await backend.release(() => undefined);
      expect(downloadSignal?.aborted).toBe(true);
      expect(sdk.received()).toEqual([]);
    } finally {
      await sdk.stop();
      sdk.cleanup();
    }
  });

  it('a proxy still starting at the release: it is closed as soon as it has started', async () => {
    const sdk = fakeMxcSdk('refuse');
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    let relay: NodalProxy | undefined;
    try {
      const backend = mxcBackend(
        sdk.load,
        'proxy',
        process.execPath,
        async () => {
          await gate;
          return (relay = await startNodalProxy([]));
        },
        sdk.sdkFrom,
      );
      const logged: string[] = [];
      const status = await createSandbox(backend, {
        log: (c) => logged.push(c),
        deadlineMs: 1_000,
      }).status();
      expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_PROBE_TIMEOUT' });
      open();
      await backend.release(() => undefined);
      expect(relay, 'the proxy did start').toBeDefined();
      expect(await refusesWithin(relay!.url, 2_000)).toBe(true);
      expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
    } finally {
      open();
      await relay?.close();
      await sdk.stop();
      sdk.cleanup();
    }
  });

  it('a proxy whose start lasts LONGER than the release bound: named at the bound, and when its start ends nothing listens', async () => {
    const sdk = fakeMxcSdk('refuse');
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    // Two backends released together: Nodal's proxy, which takes the signal,
    // and a supplied one that ignores it (closed on arrival by the backend).
    let nodalStart: Promise<NodalProxy> | undefined;
    let ignoring: NodalProxy | undefined;
    const listening = (): number =>
      process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
    try {
      const nodal = mxcBackend(
        sdk.load,
        'proxy',
        process.execPath,
        async (signal) => {
          await gate;
          nodalStart = startNodalProxy([], { signal });
          return nodalStart;
        },
        sdk.sdkFrom,
      );
      const other = mxcBackend(
        sdk.load,
        'proxy',
        process.execPath,
        async () => {
          await gate;
          return (ignoring = await startNodalProxy([]));
        },
        sdk.sdkFrom,
      );
      const logs: Record<string, unknown>[][] = [[], []];
      const statuses = await Promise.all(
        [nodal, other].map((b, i) =>
          createSandbox(b, {
            log: (code, fields) => logs[i]!.push({ event: code, fields }),
            deadlineMs: 500,
          }).status(),
        ),
      );
      for (const st of statuses) {
        expect(st).toMatchObject({ state: 'unavailable', code: 'SANDBOX_PROBE_TIMEOUT' });
      }
      // The releases started by createSandbox reach their bound with the proxy still starting.
      await Promise.all([nodal.release(() => undefined), other.release(() => undefined)]);
      for (const l of logs) {
        expect(l.map((e) => e['event'])).toEqual(['SANDBOX_UNAVAILABLE', 'SANDBOX_RELEASE_FAILED']);
        // Named once: by the probe that was waiting for it.
        expect(l[1]!['fields']).toEqual({
          remaining: ['starting the sandbox proxy: still waiting'],
        });
      }
      const before = listening();
      open();
      for (let i = 0; i < 100 && nodalStart === undefined; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // Nodal's proxy does not listen: its start rejects with the release's reason.
      await expect(nodalStart).rejects.toThrow(
        'SANDBOX_RELEASED: the sandbox is unavailable for this process and was released',
      );
      for (let i = 0; i < 100 && ignoring === undefined; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(ignoring, 'the supplied proxy did start').toBeDefined();
      // The one that ignored the signal is closed on its arrival.
      expect(await refusesWithin(ignoring!.url, 2_000)).toBe(true);
      // Nothing of either start is left listening (Node drops a closed server
      // from its list a little after its close callback: read for up to 1 s).
      for (let i = 0; i < 50 && listening() > before; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(listening()).toBeLessThanOrEqual(before);
    } finally {
      open();
      await ignoring?.close();
      await sdk.stop();
      sdk.cleanup();
    }
  }, 40_000);

  it('an opening that resumes after the release (it was loading the SDK): no broker is started, it says why', async () => {
    const sdk = fakeMxcSdk('run');
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    try {
      const backend = mxcBackend(
        () => gate.then(() => sdk.load()),
        'deny-all',
        process.execPath,
        undefined,
        sdk.sdkFrom,
      );
      const opening = backend.openContainer([], { PATH: process.env['PATH'] });
      opening.catch(() => undefined);
      await backend.release(() => undefined);
      open();
      const err = await opening.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err instanceof SandboxStartError ? err.backendMessage : err).toBe(
        'SANDBOX_RELEASED: the sandbox is unavailable for this process and was released',
      );
      // Give a broker the time to appear, if one were started.
      await new Promise((r) => setTimeout(r, 300));
      expect(await sdk.held()).toEqual({ brokers: [], hosts: [] });
    } finally {
      open();
      await sdk.stop();
      sdk.cleanup();
    }
  });

  it('a second release is the first one: the same promise, nothing done twice', async () => {
    const sdk = fakeMxcSdk('refuse');
    try {
      const backend = mxcBackend(sdk.load, 'deny-all', process.execPath, undefined, sdk.sdkFrom);
      const first = backend.release(() => undefined);
      expect(backend.release(() => undefined)).toBe(first);
      await first;
    } finally {
      await sdk.stop();
      sdk.cleanup();
    }
  });

  it(
    'the Nodal process dies outright while its broker holds an open container: the broker and the container go with it',
    () => nodalDiesOutright('run'),
    60_000,
  );

  // A frozen broker reads nothing, not even the end of its input: only the
  // operating system can take it with its parent (Windows ties them).
  it.runIf(process.platform === 'win32')(
    'the Nodal process dies outright while its broker is frozen on an opening (Windows): the broker goes with it',
    () => nodalDiesOutright('silent'),
    60_000,
  );
});

/** Un processus « Nodal » ouvre un conteneur, puis meurt d'un coup : son courtier et son conteneur ne lui survivent pas. */
async function nodalDiesOutright(mode: 'run' | 'silent'): Promise<void> {
  const sdk = fakeMxcSdk(mode);
  const dir = mkdtempSync(join(tmpdir(), 'nodal-death-'));
  const here = dirname(fileURLToPath(import.meta.url));
  const tsx = resolve(here, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = join(dir, 'runner.mts');
  const sdkModule = pathToFileURL(
    join(dirname(sdk.sdkFrom), 'node_modules', '@microsoft', 'mxc-sdk', 'v1.mjs'),
  ).href;
  writeFileSync(
    script,
    [
      `import { mxcBackend } from ${JSON.stringify(pathToFileURL(resolve(here, '..', 'index.ts')).href)};`,
      `const backend = mxcBackend(() => import(${JSON.stringify(sdkModule)}), 'deny-all', process.execPath, undefined, ${JSON.stringify(sdk.sdkFrom)});`,
      `void backend.openContainer([], { PATH: process.env.PATH }).then(() => console.log('OPENED'), (e) => console.log('FAILED ' + e));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'),
  );
  const child = spawn(process.execPath, [tsx, script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let said = '';
  child.stdout?.on('data', (d: Buffer) => (said += String(d)));
  child.stderr?.on('data', (d: Buffer) => (said += String(d)));
  try {
    // run: the container is open; silent: the broker has the request.
    for (let i = 0; i < 400; i++) {
      const { brokers, hosts } = await sdk.held();
      if (
        brokers.length > 0 &&
        (mode === 'silent' || (hosts.length > 0 && said.includes('OPENED')))
      )
        break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const { brokers, hosts } = await sdk.held();
    expect(brokers, said).toHaveLength(1);
    if (mode === 'run') expect(hosts, said).toHaveLength(1);
    child.kill();
    for (const h of hosts) await mustDie(h, 'the container host', 'the death of the Nodal process');
    await mustDie(brokers[0]!, 'the broker', 'the death of the Nodal process');
  } finally {
    child.kill();
    await sdk.stop();
    rmSync(dir, { recursive: true, force: true });
    sdk.cleanup();
  }
}

describe.runIf(process.platform === 'win32')(
  'the proxy is not reachable from the container: unavailable, then the broker, the container host and the proxy are gone (#1243, Windows) @cap:executer-une-commande/moteur',
  () => {
    it('SANDBOX_PROXY_UNREACHABLE, then nothing of the sandbox runs or listens', async () => {
      const sdk = fakeMxcSdk('run');
      let relay: NodalProxy | undefined;
      const unreachable = `http://127.0.0.1:${await closedLocalPort()}`;
      const logged: string[] = [];
      try {
        const status = await createSandbox(
          mxcBackend(
            sdk.load,
            'proxy',
            process.execPath,
            async () => {
              relay = await startNodalProxy([]);
              return { ...relay, url: unreachable };
            },
            sdk.sdkFrom,
          ),
          { log: (c) => logged.push(c) },
        ).status();
        expect(status).toMatchObject({ state: 'unavailable', code: 'SANDBOX_PROXY_UNREACHABLE' });
        const { brokers, hosts } = await sdk.held();
        expect(brokers).toHaveLength(1);
        expect(hosts.length).toBeGreaterThan(0);
        for (const h of hosts) await mustDie(h, 'the container host', AFTER);
        await mustDie(brokers[0]!, 'the broker', AFTER);
        expect(await refusesWithin(relay!.url, 5_000)).toBe(true);
        expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
      } finally {
        await sdk.stop();
        await relay?.close();
        sdk.cleanup();
      }
    }, 60_000);
  },
);
