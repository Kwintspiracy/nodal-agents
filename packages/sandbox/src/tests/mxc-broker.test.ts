// mxc-broker.test.ts — un courtier qui ne démarre pas ne laisse RIEN en
// attente (#628, invariant #4). Le Node du courtier est un chemin qui
// n'existe pas : le lancement échoue, sur tous les systèmes, sans SDK.
// Chaque attente sur le courtier (ouvrir un conteneur, sa fin, la sonde) se
// règle par une erreur codée, jamais par un silence.

import { describe, it, expect } from 'vitest';
import { join, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { MXC_BROKER_SOURCE, MxcBroker } from '../mxc-broker';
import { mxcBackend } from '../windows-mxc';
import { SandboxStartError } from '../types';
import { fakeMxcSdk, mustDie } from '@nodal-agents/test-kit';

// Une sonde que personne n'abandonne (son échéance est l'affaire de createSandbox), journal muet.
const NOT_ABANDONED = [new AbortController().signal, () => undefined] as const;

const MISSING_NODE = join(tmpdir(), 'nodal-no-such-dir', 'node.exe');
const request = { command: 'exit 0' } as ContainerRequest;

/** La promesse se règle avant `ms`, ou le test échoue en le disant. */
function settled<T>(p: Promise<T>, ms = 5_000): Promise<{ ok: T } | { err: unknown }> {
  return Promise.race([
    p.then(
      (ok) => ({ ok }),
      (err: unknown) => ({ err }),
    ),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`STILL PENDING after ${ms} ms`)), ms),
    ),
  ]);
}

describe('MxcBroker — a broker that cannot start leaves nothing pending @cap:executer-une-commande/moteur', () => {
  it('chaque ouverture en attente est rejetée avec SANDBOX_BROKER_START_FAILED et l’erreur de l’OS', async () => {
    const broker = new MxcBroker(__filename, MISSING_NODE);
    const [a, b] = await Promise.all([
      settled(broker.open(request)),
      settled(broker.open(request)),
    ]);
    for (const r of [a, b]) {
      expect('err' in r).toBe(true);
      const e = (r as { err: unknown }).err;
      expect(e).toBeInstanceOf(SandboxStartError);
      expect((e as SandboxStartError).message).toMatch(
        /^SANDBOX_START_FAILED: SANDBOX_BROKER_START_FAILED: ENOENT /,
      );
      expect((e as SandboxStartError).reasonCode).toBe('SANDBOX_BROKER_START_FAILED');
    }
  });

  it('une ouverture APRÈS l’échec relance le courtier et échoue de même, au lieu d’écrire à un processus mort', async () => {
    const broker = new MxcBroker(__filename, MISSING_NODE);
    await settled(broker.open(request));
    const again = await settled(broker.open(request));
    expect('err' in again && (again.err as Error).message).toMatch(/SANDBOX_BROKER_START_FAILED/);
  });

  it('un courtier lancé qui MEURT (ici : le SDK introuvable depuis `resolveFrom`) règle la même attente, avec SANDBOX_BROKER_EXITED et ce qu’il a écrit', async () => {
    // Le vrai script du courtier, sur le vrai Node : il résout le SDK depuis
    // un fichier à la racine du disque (aucun node_modules au-dessus), n'y
    // arrive pas, et s'arrête. NODE_PATH (posé par les lanceurs de pnpm) est
    // retiré le temps du lancement : il donnerait au courtier un autre
    // chemin vers le SDK.
    const nodePath = process.env['NODE_PATH'];
    delete process.env['NODE_PATH'];
    const broker = new MxcBroker(join(parse(tmpdir()).root, 'nodal-no-sdk-here', 'x.js'));
    let r: Awaited<ReturnType<typeof settled>>;
    try {
      r = await settled(broker.open(request), 20_000);
    } finally {
      if (nodePath !== undefined) process.env['NODE_PATH'] = nodePath;
    }
    expect('err' in r).toBe(true);
    const e = (r as { err: unknown }).err as SandboxStartError;
    expect(e).toBeInstanceOf(SandboxStartError);
    expect(e.message).toMatch(
      /^SANDBOX_START_FAILED: SANDBOX_BROKER_EXITED: .*@microsoft\/mxc-sdk/s,
    );
  }, 30_000);

  it('la somme ÉPINGLÉE du Node est vérifiée à CHAQUE lancement : un binaire changé entre deux lancements est écarté, rien n’est lancé (#628, P1-2)', async () => {
    // Un faux « node.exe » : la vérification passe avant `spawn`. Somme juste
    // → le lancement est TENTÉ (et échoue : ce n'est pas un exécutable, code
    // START_FAILED). Puis le fichier est réécrit : le lancement SUIVANT le
    // re-vérifie, l'écarte (supprimé) et ne lance rien (code NODE_UNAVAILABLE).
    const dir = mkdtempSync(join(tmpdir(), 'nodal-pin-'));
    const fake = join(dir, 'node.exe');
    writeFileSync(fake, 'not really node');
    const pin = createHash('sha256').update('not really node').digest('hex');
    try {
      const broker = new MxcBroker(__filename, fake, pin);
      const first = await settled(broker.open(request));
      const e1 = (first as { err: SandboxStartError }).err;
      // Le lancement a été TENTÉ : le système refuse ce faux binaire (une
      // erreur de lancement ou une sortie immédiate, selon l'OS) — pas un refus
      // de la somme.
      expect(e1.message, e1.message).toMatch(/SANDBOX_BROKER_(START_FAILED|EXITED)/);
      expect(e1.reasonCode).not.toBe('SANDBOX_BROKER_NODE_UNAVAILABLE');
      writeFileSync(fake, 'tampered between two launches');
      const second = await settled(broker.open(request));
      const e = (second as { err: SandboxStartError }).err;
      expect(e).toBeInstanceOf(SandboxStartError);
      expect(e.reasonCode).toBe('SANDBOX_BROKER_NODE_UNAVAILABLE');
      expect(e.message).toMatch(/not the pinned/);
      expect(existsSync(fake)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('écrire à / tuer un conteneur dont le courtier est MORT ne relance AUCUN courtier (seule une ouverture lance, et vérifie son Node)', async () => {
    // Un faux SDK, résolu par le vrai script du courtier depuis `resolveFrom` :
    // `spawn` rend un processus qui ne finit jamais. Aucun MXC requis.
    const dir = mkdtempSync(join(tmpdir(), 'nodal-fake-sdk-'));
    const sdkDir = join(dir, 'node_modules', '@microsoft', 'mxc-sdk');
    mkdirSync(sdkDir, { recursive: true });
    writeFileSync(
      join(sdkDir, 'package.json'),
      JSON.stringify({ name: '@microsoft/mxc-sdk', exports: { './v1': './v1.mjs' } }),
    );
    writeFileSync(
      join(sdkDir, 'v1.mjs'),
      'export async function spawn() { return { id: 4242, standardInput: null, standardOutput: null, standardError: null, wait: () => new Promise(() => {}), kill() {}, dispose() {} }; }\n',
    );
    const broker = new MxcBroker(join(dir, 'x.js'));
    const internals = broker as unknown as { proc: { child: ChildProcess } | null };
    try {
      const c = await broker.open(request);
      expect(c.pid).toBe(4242);
      internals.proc!.child.kill();
      const end = await settled(c.exited, 10_000);
      expect((end as { ok: { output: string } }).ok.output).toMatch(/SANDBOX_BROKER_EXITED/);
      expect(internals.proc).toBeNull();
      c.write('late input\n');
      c.kill();
      expect(internals.proc).toBeNull(); // rien relancé
    } finally {
      internals.proc?.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('la sonde du backend rend `unavailable` avec le code SANDBOX_BROKER_START_FAILED', async () => {
    // Un SDK qui dit oui à tout : seul le lancement du courtier peut échouer.
    const sdk = {
      getPlatformSupport: () => ({
        isSupported: true,
        reason: '',
        availableMethods: ['processcontainer'],
        isolationTier: 'base-container',
      }),
      getAvailableBackends: () => [
        { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] },
      ],
    };
    const backend = mxcBackend(() => Promise.resolve(sdk as never), 'deny-all', MISSING_NODE);
    const r = await settled(backend.probe(...NOT_ABANDONED));
    expect('ok' in r).toBe(true);
    const status = (r as { ok: Awaited<ReturnType<typeof backend.probe>> }).ok;
    expect(status.state).toBe('unavailable');
    if (status.state !== 'unavailable') return;
    expect(status.code).toBe('SANDBOX_BROKER_START_FAILED');
    expect(status.reason).toMatch(/^SANDBOX_BROKER_START_FAILED: ENOENT /);
  });
});

describe('MxcBroker — an opening can be cancelled, and the broker closed for good (#1243, tous systèmes) @cap:executer-une-commande/moteur', () => {
  it('an opening cancelled before the container exists: it rejects with the reason, and the container that opens anyway is killed on the broker side', async () => {
    const sdk = fakeMxcSdk('run', { openDelayMs: 1_000 });
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      const abort = new AbortController();
      const opening = broker.open(
        {
          command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
          workingDirectory: tmpdir(),
          environment: { PATH: process.env['PATH'] ?? '' },
        } as unknown as ContainerRequest,
        abort.signal,
      );
      abort.abort(new Error('no longer wanted'));
      expect(await settled(opening)).toEqual({ err: new Error('no longer wanted') });
      // The container opens one second later, on the broker side: it is killed there.
      await sdk.untilSpawned(1, 5_000);
      const { hosts } = await sdk.held();
      expect(hosts).toHaveLength(1);
      await mustDie(
        hosts[0]!,
        'the container opened after its opening was cancelled',
        'the cancel',
      );
    } finally {
      await broker.close();
      await sdk.stop();
      sdk.cleanup();
    }
  }, 30_000);

  it('a close while a container is open: the broker stops it at the end of its input and leaves as soon as it is gone, not at its bound', async () => {
    const sdk = fakeMxcSdk('run');
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      await broker.open({
        command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
        workingDirectory: tmpdir(),
        environment: { PATH: process.env['PATH'] ?? '' },
      } as unknown as ContainerRequest);
      const { brokers, hosts } = await sdk.held();
      expect(hosts).toHaveLength(1);
      // close() resolves: the broker said it left with nothing open (exit 0),
      // not at its bound with the container still there (BROKER_EXIT_LEFT_OPEN).
      await broker.close();
      await mustDie(hosts[0]!, 'the open container', 'the close of its broker');
      await mustDie(brokers[0]!, 'the broker', 'its close');
    } finally {
      await broker.close();
      await sdk.stop();
      sdk.cleanup();
    }
  }, 30_000);

  it('a close that crosses two openings in flight: the broker waits for both, stops each container on arrival, then ends by itself', async () => {
    // The containers open one second after their request; the close comes first.
    const sdk = fakeMxcSdk('run', { openDelayMs: 1_000 });
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    const opening = (): Promise<unknown> =>
      broker.open({
        command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
        workingDirectory: tmpdir(),
        environment: { PATH: process.env['PATH'] ?? '' },
      } as unknown as ContainerRequest);
    try {
      const outcomes = [settled(opening(), 10_000), settled(opening(), 10_000)];
      expect(await sdk.untilReceived(2, 2_000), 'both openings reached the SDK').toHaveLength(2);
      // close() resolves: the broker said it left with nothing open (exit 0).
      await broker.close();
      for (const r of await Promise.all(outcomes)) {
        expect('err' in r && r.err instanceof SandboxStartError ? r.err.backendMessage : r).toBe(
          'SANDBOX_BROKER_CLOSED: the sandbox broker was closed',
        );
      }
      // The broker did not leave before the openings arrived: both containers were opened...
      const { brokers, hosts } = await sdk.held();
      expect(hosts, 'the broker waited for the openings in flight').toHaveLength(2);
      // ...and stopped on arrival.
      for (const h of hosts)
        await mustDie(h, 'a container that arrived after the close', 'its arrival');
      await mustDie(brokers[0]!, 'the broker', 'the end of its input');
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      sdk.cleanup();
    }
  }, 30_000);

  it.each([
    [
      'a container that does not stop',
      { killIgnored: true },
      /^SANDBOX_BROKER_LEFT_OPEN: the sandbox broker reached its 3 s bound with container host\(s\) still running \(pid \d+\)$/,
    ],
    [
      'an opening that never arrives',
      { openDelayMs: 60_000 },
      /^SANDBOX_BROKER_LEFT_OPEN: the sandbox broker reached its 3 s bound with 1 opening\(s\) still in flight$/,
    ],
  ] as const)(
    'a broker that reaches its bound with %s says so by its exit, and close() names it',
    async (_what, machine, said) => {
      const sdk = fakeMxcSdk('run', machine);
      const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
      try {
        const opened = broker.open({
          command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
          workingDirectory: tmpdir(),
          environment: { PATH: process.env['PATH'] ?? '' },
        } as unknown as ContainerRequest);
        opened.catch(() => undefined);
        if ('killIgnored' in machine) await opened;
        else {
          // Avant #1278, cette attente continuait en silence après 2 s, et le
          // test ne demandait le courtier au faux qu'après close() (borné à
          // 10 s) : il tolérait 12 s. La borne qui lève garde ces 12 s.
          await sdk.untilReceived(1, 12_000);
        }
        const closing = await settled(broker.close(), 10_000);
        expect('err' in closing ? String((closing.err as Error).message) : 'resolved').toMatch(
          said,
        );
        const { brokers, hosts } = await sdk.held();
        if ('killIgnored' in machine) {
          expect(String((closing as { err: Error }).err.message)).toContain(String(hosts[0]!.pid));
        }
        await mustDie(brokers[0]!, 'the broker', 'its bound');
      } finally {
        await sdk.stop();
        sdk.cleanup();
      }
    },
    // Au pire : l'attente (12 s) + close() (10 s) + la mort du courtier (10 s)
    // + stop() (5 s par veille, deux au plus) = 42 s. La borne du cas passe
    // au-dessus, pour que ce soit chaque borne intérieure qui dise son rouge.
    50_000,
  );

  it.each([
    [
      'stopped through its handle before it says anything',
      200,
      /^SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its 0\.2 s grace and was stopped through its handle$/,
    ],
    [
      'leaving at its own bound',
      10_000,
      /^SANDBOX_BROKER_LEFT_OPEN: the sandbox broker reached its 3 s bound with container host\(s\) still running \(pid (\d+)\)$/,
    ],
  ] as const)(
    'two brokers in a row: the second, %s, never carries the last words of the first',
    async (_how, grace, said) => {
      const sdk = fakeMxcSdk('run', { killIgnored: true });
      const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
      const internals = broker as unknown as { proc: { child: ChildProcess } | null };
      const run = (): Promise<{ pid: number; exited: Promise<unknown> }> =>
        broker.open({
          command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
          workingDirectory: tmpdir(),
          environment: { PATH: process.env['PATH'] ?? '' },
        } as unknown as ContainerRequest);
      try {
        // The first broker loses its input without a close: it reaches its
        // bound, names the container it could not stop, and leaves.
        const first = await run();
        internals.proc!.child.stdin!.end();
        expect(await settled(first.exited, 10_000)).toEqual({
          ok: { code: null, output: 'SANDBOX_BROKER_EXITED' },
        });
        // A new broker opens the next container; it is the one being closed.
        const second = await run();
        expect(second.pid).not.toBe(first.pid);
        const closing = await settled(broker.close(grace), 15_000);
        const message = 'err' in closing ? String((closing.err as Error).message) : 'resolved';
        expect(message).toMatch(said);
        expect(message).not.toContain(String(first.pid));
        const named = said.exec(message)?.[1];
        if (named !== undefined) expect(Number(named)).toBe(second.pid);
      } finally {
        await broker.close().catch(() => undefined);
        await sdk.stop();
        sdk.cleanup();
      }
    },
    40_000,
  );

  it("the end of a broker, seen after the next one was asked: it settles its own requests only, and the next broker's opening goes through", async () => {
    const sdk = fakeMxcSdk('run');
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    const internals = broker as unknown as { proc: { child: ChildProcess } | null };
    const run = (): Promise<{ pid: number; exited: Promise<unknown> }> =>
      broker.open({
        command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
        workingDirectory: tmpdir(),
        environment: { PATH: process.env['PATH'] ?? '' },
      } as unknown as ContainerRequest);
    try {
      const first = await run();
      // The first broker no longer serves (stopped through its handle), and
      // its `exit` cannot be seen before the next tick: the next opening, in
      // this same tick, starts a second broker and is sent to it.
      internals.proc!.child.kill();
      const second = settled(run(), 10_000);
      // The first broker's end arrives now, while the second one has a request.
      expect(await settled(first.exited, 10_000)).toEqual({
        ok: { code: null, output: 'SANDBOX_BROKER_EXITED' },
      });
      const r = await second;
      expect('ok' in r ? typeof r.ok.pid : r).toBe('number');
      expect((await sdk.held()).brokers).toHaveLength(2);
      // The second broker still holds its container, and leaves in order when closed.
      await broker.close();
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      sdk.cleanup();
    }
  }, 40_000);

  it("a failure in the broker's handling of an open container: the opening is refused with it, the container is stopped, the broker serves on", async () => {
    const sdk = fakeMxcSdk('run', { outputThrows: true });
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      const r = await settled(
        broker.open({
          command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
          workingDirectory: tmpdir(),
          environment: { PATH: process.env['PATH'] ?? '' },
        } as unknown as ContainerRequest),
        10_000,
      );
      expect('err' in r && r.err instanceof SandboxStartError ? r.err.backendMessage : r).toBe(
        'SANDBOX_BROKER_HANDLER_FAILED: fake: the container output cannot be read',
      );
      const { brokers, hosts } = await sdk.held();
      expect(hosts).toHaveLength(1);
      await mustDie(hosts[0]!, 'the container whose handling failed', 'the failure');
      expect(brokers[0]!.alive(), 'the broker did not fall with it').toBe(true);
      // Nothing left open: the broker leaves with exit 0, close() resolves.
      await broker.close();
      await mustDie(brokers[0]!, 'the broker', 'its close');
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      sdk.cleanup();
    }
  }, 30_000);

  it('the broker output breaks while it answers (nobody listens any more): it stops its containers and leaves, exit 0', async () => {
    const sdk = fakeMxcSdk('run');
    const dir = mkdtempSync(join(tmpdir(), 'nodal-broker-epipe-'));
    const script = join(dir, 'broker.cjs');
    writeFileSync(script, MXC_BROKER_SOURCE);
    const child = spawn(process.execPath, [script, sdk.sdkFrom], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    const ask = (id: number): void => {
      child.stdin?.write(
        `${JSON.stringify({
          op: 'open',
          id,
          request: {
            command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
            workingDirectory: tmpdir(),
            environment: { PATH: process.env['PATH'] ?? '' },
          },
        })}\n`,
      );
    };
    try {
      let said = '';
      const opened = new Promise<void>((r) =>
        child.stdout?.on('data', (d: Buffer) => {
          said += String(d);
          if (said.includes('"opened":true')) r();
        }),
      );
      ask(1);
      await opened;
      // The runner side of its output goes away; the next answer breaks.
      child.stdout?.destroy();
      ask(2);
      // Avant #1278, cette attente continuait en silence après 4 s, puis la
      // sortie était attendue encore 10 s, et le courtier ne sort qu'après la
      // seconde demande : il tolérait 14 s. La borne qui lève garde ces 14 s.
      await sdk.untilReceived(2, 14_000);
      const code = await Promise.race([
        exited,
        new Promise<string>((r) => setTimeout(() => r('still running'), 10_000)),
      ]);
      expect(code, 'it left with nothing open').toBe(0);
      const { hosts } = await sdk.held();
      expect(hosts).toHaveLength(2);
      for (const h of hosts) await mustDie(h, 'a container of the broker', 'its broken output');
    } finally {
      child.kill();
      await sdk.stop();
      rmSync(dir, { recursive: true, force: true });
      sdk.cleanup();
    }
    // Au pire : l'attente (14 s) + la sortie (10 s) + la mort des deux
    // conteneurs (10 s chacun) + stop() (5 s par veille, trois) = 59 s. La borne
    // du cas passe au-dessus, pour que ce soit chaque borne intérieure qui dise
    // son rouge.
  }, 70_000);

  it('a closed broker: what waited is rejected, the broker has ended, and no broker is started again', async () => {
    const sdk = fakeMxcSdk('silent');
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      const waiting = broker.open(request);
      for (let i = 0; i < 100 && (await sdk.held()).brokers.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const { brokers } = await sdk.held();
      expect(brokers).toHaveLength(1);
      const outcome = settled(waiting, 10_000);
      await expect(broker.close(200)).rejects.toThrow(
        'SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its 0.2 s grace and was stopped through its handle',
      );
      const r = await outcome;
      expect('err' in r && r.err instanceof SandboxStartError ? r.err.backendMessage : r).toBe(
        'SANDBOX_BROKER_CLOSED: the sandbox broker was closed',
      );
      // The frozen broker did not end by itself: it was stopped through its handle.
      await mustDie(brokers[0]!, 'the frozen broker', 'close');
      const again = await settled(broker.open(request));
      expect(
        'err' in again && again.err instanceof SandboxStartError ? again.err.backendMessage : again,
      ).toBe('SANDBOX_BROKER_CLOSED: the sandbox broker was closed');
      expect((await sdk.held()).brokers).toHaveLength(1);
    } finally {
      await sdk.stop();
      sdk.cleanup();
    }
  }, 30_000);

  it('an opening asked while close() waits for the broker to leave: refused at once with SANDBOX_BROKER_CLOSED, registered nowhere', async () => {
    const sdk = fakeMxcSdk('silent');
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    const internals = broker as unknown as {
      proc: { child: ChildProcess; pending: Map<number, unknown> } | null;
    };
    try {
      const waiting = broker.open(request);
      waiting.catch(() => undefined);
      for (let i = 0; i < 100 && (await sdk.held()).brokers.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // The broker is frozen: close() waits for it for its whole grace.
      const closing = settled(broker.close(20_000), 30_000);
      const proc = internals.proc!;
      expect(proc.child.exitCode, 'the broker is still leaving').toBeNull();
      const late = await settled(broker.open(request), 1_000);
      expect(
        'err' in late && late.err instanceof SandboxStartError ? late.err.backendMessage : late,
      ).toBe('SANDBOX_BROKER_CLOSED: the sandbox broker was closed');
      expect(proc.pending.size, 'nothing registered on the leaving broker').toBe(0);
      proc.child.kill();
      await closing;
    } finally {
      await sdk.stop();
      sdk.cleanup();
    }
  }, 40_000);
});

/**
 * Un courtier dont le processus existe mais dont le script n'a encore rien lu :
 * un module préchargé (`NODE_OPTIONS`) bloque son fil avant que le script ne
 * commence, jusqu'à ce que LE TEST le relâche (`release` pose un fichier que
 * le module attend). L'état « n'a encore rien lu » est donc certain tant que
 * le test ne l'a pas relâché, quelle que soit la charge de la machine. Seul le
 * courtier lancé pendant `start` en hérite.
 */
function heldStart(): {
  start: <T>(fn: () => T) => T;
  release: () => void;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-slow-broker-'));
  const preload = join(dir, 'held.cjs');
  const gate = join(dir, 'released');
  writeFileSync(
    preload,
    [
      `const { existsSync } = require('fs');`,
      `while (!existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`,
      '',
    ].join('\n'),
  );
  const release = (): void => writeFileSync(gate, '');
  return {
    release,
    start: <T>(fn: () => T): T => {
      const before = process.env['NODE_OPTIONS'];
      process.env['NODE_OPTIONS'] = `--require "${preload.replace(/\\/g, '/')}"`;
      try {
        return fn();
      } finally {
        if (before === undefined) delete process.env['NODE_OPTIONS'];
        else process.env['NODE_OPTIONS'] = before;
      }
    },
    cleanup: () => {
      release();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('MxcBroker — a broker whose script has not read anything yet (#1243) @cap:executer-une-commande/moteur', () => {
  const runRequest = (): ContainerRequest =>
    ({
      command: `"${process.execPath}" "-e" "setInterval(()=>{},1000)"`,
      workingDirectory: tmpdir(),
      environment: { PATH: process.env['PATH'] ?? '' },
    }) as unknown as ContainerRequest;

  it('closed before it reads: it reads the opening and the end together, stops the container on arrival and leaves, exit 0', async () => {
    const sdk = fakeMxcSdk('run');
    const slow = heldStart();
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      const outcome = settled(
        slow.start(() => broker.open(runRequest())),
        10_000,
      );
      // The child exists, its script is held: nothing reached the SDK.
      expect(sdk.received()).toEqual([]);
      // Closed while it is held, released only then: it reads both together.
      const closing = broker.close(25_000);
      slow.release();
      await closing;
      const r = await outcome;
      expect('err' in r && r.err instanceof SandboxStartError ? r.err.backendMessage : r).toBe(
        'SANDBOX_BROKER_CLOSED: the sandbox broker was closed',
      );
      const { brokers, hosts } = await sdk.held();
      expect(brokers).toHaveLength(1);
      for (const h of hosts)
        await mustDie(h, 'a container opened by a closed broker', 'its arrival');
      await mustDie(brokers[0]!, 'the broker', 'its close');
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      slow.cleanup();
      sdk.cleanup();
    }
  }, 60_000);

  it('cancelled before it reads (the probe deadline): it reads the opening then the cancel, and stops the container on arrival', async () => {
    const sdk = fakeMxcSdk('run');
    const slow = heldStart();
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    const abort = new AbortController();
    try {
      const outcome = settled(
        slow.start(() => broker.open(runRequest(), abort.signal)),
        10_000,
      );
      expect(sdk.received()).toEqual([]);
      // Cancelled while it is held, released only then: it reads the opening, then the cancel.
      abort.abort(new Error('the probe deadline'));
      slow.release();
      const r = await outcome;
      expect('err' in r ? String((r.err as Error).message) : r).toBe('the probe deadline');
      for (let i = 0; i < 200 && (await sdk.held()).hosts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const { brokers, hosts } = await sdk.held();
      expect(hosts).toHaveLength(1);
      await mustDie(hosts[0]!, 'the container of a cancelled opening', 'its arrival');
      expect(brokers[0]!.alive(), 'the broker serves on').toBe(true);
      await broker.close(25_000);
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      slow.cleanup();
      sdk.cleanup();
    }
  }, 60_000);

  it('still not reading when its grace is over: stopped through its handle, and it never opened anything', async () => {
    const sdk = fakeMxcSdk('run');
    const slow = heldStart();
    const broker = new MxcBroker(sdk.sdkFrom, process.execPath);
    try {
      const outcome = settled(
        slow.start(() => broker.open(runRequest())),
        10_000,
      );
      // Never released: its script cannot run before the handle stops it.
      await expect(broker.close(200)).rejects.toThrow(
        'SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its 0.2 s grace and was stopped through its handle',
      );
      await outcome;
      // Give a container the time to appear, if the script had run.
      await new Promise((r) => setTimeout(r, 500));
      expect(sdk.received()).toEqual([]);
      expect((await sdk.held()).hosts).toEqual([]);
    } finally {
      await broker.close().catch(() => undefined);
      await sdk.stop();
      slow.cleanup();
      sdk.cleanup();
    }
  }, 30_000);
});
