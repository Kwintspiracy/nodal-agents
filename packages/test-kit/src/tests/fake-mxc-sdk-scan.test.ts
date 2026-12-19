// Le scan des pids du faux SDK MXC tourne dans un minuteur (#1278). Une ligne
// fausse ne doit ni sortir de là comme une erreur non rattrapée du worker, sans
// nommer le test, ni coûter plus qu'elle-même : les pids qui la suivent sont
// tenus (donc arrêtés par `stop()`), et `cleanup()` la dit.
//
// Les seuls pids écrits ici sont ceux d'enfants que ce fichier possède :
// cachés, jamais détachés, sans sortie héritée, et un seul propriétaire
// (`afterEach`) qui les arrête par leur poignée sur tous les chemins. Jamais un
// nombre écrit à la main : le faux le tiendrait, et `stop()` viserait un
// processus de la machine.

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeMxcSdk } from '../fake-mxc-sdk';

const owned: Array<{ child: ChildProcess; exited: Promise<unknown> }> = [];
afterEach(async () => {
  for (const { child, exited } of owned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

/** Un enfant à ce fichier, qui ne fait qu'attendre. */
async function ownedChild(): Promise<{ pid: number; exited: Promise<unknown> }> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = once(child, 'exit');
  owned.push({ child, exited });
  await once(child, 'spawn');
  return { pid: child.pid!, exited };
}

/** Laisse passer au moins un tour du scan (toutes les 25 ms). */
async function afterScanTicks(): Promise<void> {
  // Les minuteurs de Node partent dans l'ordre de leur échéance : celui du scan,
  // armé à la création du faux pour 25 ms, part avant ce délai de 200 ms.
  await new Promise((r) => setTimeout(r, 200));
}

describe('the fake MXC SDK scanning its pid files in a timer (#1278)', () => {
  for (const [name, kind] of [
    ['spawned.txt', 'hosts'],
    ['brokers.txt', 'brokers'],
  ] as const) {
    it(`a wrong line in ${name} costs only itself: the pid after it is held and stopped, and cleanup() says the line`, async () => {
      const before = await ownedChild();
      const after = await ownedChild();
      const sdk = fakeMxcSdk('refuse');
      const dir = dirname(sdk.sdkFrom);
      const file = join(dir, name);
      writeFileSync(file, `${String(before.pid)}\n12x\n${String(after.pid)}\n`);
      await afterScanTicks();
      // The file is emptied: what follows is what the TIMER's scan saw, not a
      // reading of held() or cleanup() of their own.
      writeFileSync(file, '');
      const held = await sdk.held();
      expect(held[kind].map((w) => w.pid)).toEqual([before.pid, after.pid]);
      expect(held[kind === 'hosts' ? 'brokers' : 'hosts']).toEqual([]);
      // stop() reaches both, the one after the wrong line included.
      await sdk.stop();
      await Promise.all([before.exited, after.exited]);
      expect(() => sdk.cleanup()).toThrow(
        `fake MXC SDK: a pid file it watches holds a wrong line, not watched: ${file}, line 2: not a pid: "12x"`,
      );
      expect(existsSync(dir)).toBe(false);
    }, 30_000);
  }

  it('a line still being written is no wrong line: nothing is held, and cleanup() is silent', async () => {
    const sdk = fakeMxcSdk('refuse');
    const dir = dirname(sdk.sdkFrom);
    writeFileSync(join(dir, 'spawned.txt'), '12');
    await afterScanTicks();
    expect(await sdk.held()).toEqual({ brokers: [], hosts: [] });
    expect(() => sdk.cleanup()).not.toThrow();
    expect(existsSync(dir)).toBe(false);
  });
});
