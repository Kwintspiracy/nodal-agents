// probe-abandon-windows.test.ts — une sonde MXC qui fige : à son échéance,
// plus rien d'elle ne vit (#1243, relecture de #1249, passes 3 et 4).
//
// La sonde lance, dans son conteneur, une commande qui ne finit jamais et
// l'attend. À l'échéance, l'état est `SANDBOX_PROBE_TIMEOUT` ; puis le ménage
// de la sonde tue la commande et ferme le conteneur, et la relâche du backend
// arrête le courtier. Les assertions portent sur la MACHINE, par des veilles
// (`watchProcess`) ouvertes dès que chaque pid est connu : la commande, et
// pour le faux MXC l'hôte du conteneur et le courtier, ne vivent plus.
//
// Le `finally` arrête par ce que le test TIENT, pour que rien ne survive même
// si le ménage régresse : la veille de la commande, les veilles du faux SDK
// (ses hôtes, son courtier), et pour le vrai MXC la relâche du backend.
//
//   - le faux MXC (test-kit `fakeMxcSdk`) : Windows, son hôte de job passe par
//     cmd.exe ;
//   - le vrai MXC, palier base-container : la commande du conteneur est un
//     processus de la machine, que son pid désigne (mesuré : visible de
//     l'hôte, mort 0,5 s après l'échéance).

import { describe, it, expect } from 'vitest';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import {
  bareMxcProxy,
  fakeMxcSdk,
  mustDie,
  watchProcess,
  type ProcessWatch,
} from '@nodal-agents/test-kit';
import { createSandbox } from '../status';
import { mxcBackend, type ProbeMeasure } from '../windows-mxc';
import type { SandboxStatus } from '../types';
import { tier } from './mxc-tier';

const isWindows = process.platform === 'win32';

/** Le délai de la sonde ici : au-dessus de ce que met une sonde MXC à froid jusqu'à ses mesures. */
const DEADLINE_MS = 15_000;

const AFTER = 'the probe deadline';

/**
 * La mesure qui fige : une commande du conteneur qui dit son pid (une veille
 * s'ouvre aussitôt dessus) puis ne finit jamais, attendue jusqu'au bout.
 */
function hangingMeasure(seen: { watch?: ProcessWatch }): ProbeMeasure {
  return {
    unverified: 'SANDBOX_EGRESS_UNVERIFIED',
    checks: 'a command of the probe ends',
    measure: async (c) => {
      const p = await c.start(
        `"${process.execPath}" -e "console.log('PID '+process.pid);setInterval(()=>{},1000)"`,
      );
      let out = '';
      const pid = await c.until(
        new Promise<number>((resolve) =>
          p.stdout?.on('data', (chunk: Buffer | string) => {
            out += String(chunk);
            const m = /PID (\d+)/.exec(out);
            if (m) resolve(Number(m[1]));
          }),
        ),
        'the pid of the hanging command',
      );
      seen.watch = await watchProcess(pid);
      await c.until(p.done, 'the hanging command');
      return [];
    },
  };
}

/** Le `finally` : la commande sans fin arrêtée par sa veille si elle vit encore. */
function stopCommand(seen: { watch?: ProcessWatch }): void {
  seen.watch?.kill();
  seen.watch?.release();
}

describe.runIf(isWindows)(
  'a probe that hangs on the fake MXC: at the deadline its command, its container and its broker are gone (#1243) @cap:executer-une-commande/moteur',
  () => {
    it('SANDBOX_PROBE_TIMEOUT, then the hanging command, the container host and the broker are no longer running; nothing left to report', async () => {
      const sdk = fakeMxcSdk('run');
      const proxy = await bareMxcProxy();
      const seen: { watch?: ProcessWatch } = {};
      const logged: string[] = [];
      try {
        const status = await createSandbox(
          mxcBackend(
            sdk.load,
            'proxy',
            process.execPath,
            () => Promise.resolve(proxy),
            sdk.sdkFrom,
            [hangingMeasure(seen)],
          ),
          { log: (code) => logged.push(code), deadlineMs: DEADLINE_MS },
        ).status();
        expect(status, JSON.stringify(status)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_PROBE_TIMEOUT',
        });
        expect(seen.watch, 'the hanging command started').toBeDefined();
        await mustDie(seen.watch!, 'the hanging command', AFTER);
        const { brokers, hosts } = await sdk.held();
        expect(hosts.length).toBeGreaterThan(0);
        for (const h of hosts) await mustDie(h, 'the container host', AFTER);
        expect(brokers).toHaveLength(1);
        await mustDie(brokers[0]!, 'the broker', AFTER);
        expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
      } finally {
        stopCommand(seen);
        await sdk.stop();
        await proxy.close();
        sdk.cleanup();
      }
    }, 90_000);
  },
);

describe.runIf(isWindows && tier === 'base-container')(
  'a probe that hangs on the real MXC: at the deadline its command is gone (#1243, base-container tier) @cap:executer-une-commande/moteur',
  () => {
    it('SANDBOX_PROBE_TIMEOUT, then the hanging command no longer runs on this machine; nothing left to report', async (ctx) => {
      // Le « proxy » est un écouteur TCP nu : la sonde n'a besoin que de le joindre.
      const listener = createServer((socket) => {
        socket.on('error', () => undefined);
        socket.end();
      });
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const { port } = listener.address() as AddressInfo;
      const seen: { watch?: ProcessWatch } = {};
      const logged: string[] = [];
      const backend = mxcBackend(
        undefined,
        'proxy',
        {},
        () =>
          Promise.resolve({
            url: `http://127.0.0.1:${port}`,
            refusedCount: () => 0,
            close: () => Promise.resolve(),
          }),
        undefined,
        [hangingMeasure(seen)],
      );
      try {
        const status: SandboxStatus = await createSandbox(backend, {
          log: (code) => logged.push(code),
          deadlineMs: DEADLINE_MS,
        }).status();
        if (status.state === 'unavailable' && status.code === 'SANDBOX_PROXY_UNREACHABLE') {
          // La machine jette les paquets du conteneur vers la boucle locale : la
          // sonde s'arrête avant ses mesures, rien ne fige. Dit, jamais vert.
          const missing = `precondition missing: the container does not reach the host loopback here (${status.reason})`;
          console.warn(`SKIPPED probe abandon on the real MXC: ${missing}`);
          ctx.skip(missing);
          return;
        }
        expect(status, JSON.stringify(status)).toMatchObject({
          state: 'unavailable',
          code: 'SANDBOX_PROBE_TIMEOUT',
        });
        expect(seen.watch, 'the hanging command started').toBeDefined();
        await mustDie(seen.watch!, 'the hanging command', AFTER);
        expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
      } finally {
        // La relâche du backend (idempotente) : sa sonde rangée, son courtier arrêté.
        await backend.release(() => undefined);
        stopCommand(seen);
        listener.close();
      }
    }, 120_000);
  },
);
