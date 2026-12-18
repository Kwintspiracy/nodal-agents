// probe-abandon-windows.test.ts — une sonde MXC qui fige : à son échéance,
// plus rien d'elle ne vit (#1243, relecture de #1249, passe 3).
//
// La sonde lance, dans son conteneur, une commande qui ne finit jamais et
// l'attend. À l'échéance, l'état est `SANDBOX_PROBE_TIMEOUT` ; puis le ménage
// de la sonde tue la commande et ferme le conteneur. Les assertions portent
// sur la MACHINE : le pid de la commande, et pour le faux MXC celui de l'hôte
// du conteneur, ne sont plus vivants.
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
import { bareMxcProxy, fakeMxcSdk } from '@nodal-agents/test-kit';
import { createSandbox } from '../status';
import { mxcBackend, type ProbeMeasure } from '../windows-mxc';
import type { SandboxStatus } from '../types';
import { tier } from './mxc-tier';

const isWindows = process.platform === 'win32';

/** Le délai de la sonde ici : au-dessus de ce que met une sonde MXC à froid jusqu'à ses mesures. */
const DEADLINE_MS = 15_000;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Attend que plus aucun de ces pid ne vive (10 s au plus : la borne du ménage). */
async function allEnded(pids: readonly number[]): Promise<number[]> {
  for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
  return pids.filter(alive);
}

/**
 * La mesure qui fige : une commande du conteneur qui dit son pid puis ne finit
 * jamais, attendue jusqu'au bout.
 */
function hangingMeasure(seen: { pid?: number }): ProbeMeasure {
  return {
    unverified: 'SANDBOX_EGRESS_UNVERIFIED',
    checks: 'a command of the probe ends',
    measure: async (c) => {
      const p = await c.start(
        `"${process.execPath}" -e "console.log('PID '+process.pid);setInterval(()=>{},1000)"`,
      );
      let out = '';
      seen.pid = await c.until(
        new Promise<number>((resolve) =>
          p.stdout?.on('data', (chunk: Buffer | string) => {
            out += String(chunk);
            const m = /PID (\d+)/.exec(out);
            if (m) resolve(Number(m[1]));
          }),
        ),
        'the pid of the hanging command',
      );
      await c.until(p.done, 'the hanging command');
      return [];
    },
  };
}

describe.runIf(isWindows)(
  'a probe that hangs on the fake MXC: at the deadline its command and its container are gone (#1243) @cap:executer-une-commande/moteur',
  () => {
    it('SANDBOX_PROBE_TIMEOUT, then the hanging command and the container host are no longer running; nothing left to report', async () => {
      const sdk = fakeMxcSdk('run');
      const proxy = await bareMxcProxy();
      const seen: { pid?: number } = {};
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
        expect(seen.pid, 'the hanging command started').toBeTypeOf('number');
        const hosts = sdk.spawned();
        expect(hosts.length).toBeGreaterThan(0);
        expect(await allEnded([seen.pid!, ...hosts])).toEqual([]);
        expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
      } finally {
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
      const seen: { pid?: number } = {};
      const logged: string[] = [];
      try {
        const status: SandboxStatus = await createSandbox(
          mxcBackend(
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
          ),
          { log: (code) => logged.push(code), deadlineMs: DEADLINE_MS },
        ).status();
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
        expect(seen.pid, 'the hanging command started').toBeTypeOf('number');
        expect(await allEnded([seen.pid!])).toEqual([]);
        expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
      } finally {
        listener.close();
      }
    }, 120_000);
  },
);
