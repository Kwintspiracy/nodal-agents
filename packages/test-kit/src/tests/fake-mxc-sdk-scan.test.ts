// Le scan des pids du faux SDK MXC tourne dans un minuteur (#1278). Une ligne
// fausse, ou un fichier qui ne se lit pas, ne doit ni sortir de là comme une
// erreur non rattrapée du worker, sans nommer le test, ni coûter plus
// qu'elle-même : les pids qui restent lisibles sont tenus (donc arrêtés par
// `stop()`), et `cleanup()` dit l'erreur.
//
// Les seuls pids écrits ici sont ceux d'enfants que ce fichier possède :
// cachés, jamais détachés, sans sortie héritée, et un seul propriétaire
// (`afterEach`) qui les arrête par leur poignée sur tous les chemins. Jamais un
// nombre écrit à la main : le faux le tiendrait, et `stop()` viserait un
// processus de la machine. Chaque faux est rangé par `cleanup()` dans un
// `finally`, comme dans toute suite qui s'en sert.

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeMxcSdk, type FakeMxcSdk } from '../fake-mxc-sdk';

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

/**
 * Un faux, et son `cleanup()` : appelé par le cas qui le prouve, ou par le
 * `finally` si le cas a rougi avant.
 */
async function withFake(
  body: (sdk: FakeMxcSdk, dir: string, cleanup: () => void) => Promise<void>,
): Promise<void> {
  const sdk = fakeMxcSdk('refuse');
  let cleaned = false;
  const cleanup = (): void => {
    cleaned = true;
    sdk.cleanup();
  };
  try {
    await body(sdk, dirname(sdk.sdkFrom), cleanup);
  } catch (err) {
    // Le corps a rougi avant de ranger le faux. Le rangement de secours garde
    // l'erreur du CORPS, celle qui explique le rouge : l'erreur de `cleanup()`
    // est ici attendue, puisque le cas a lui-même écrit la ligne ou le fichier
    // faux qu'elle dit.
    if (!cleaned) {
      try {
        sdk.cleanup();
      } catch {
        /* attendue, voir plus haut */
      }
    }
    throw err;
  }
  if (!cleaned) sdk.cleanup();
}

const FILES = [
  ['spawned.txt', 'hosts', 'brokers.txt', 'brokers'],
  ['brokers.txt', 'brokers', 'spawned.txt', 'hosts'],
] as const;

describe('the fake MXC SDK scanning its pid files in a timer (#1278)', () => {
  for (const [name, kind, , otherKind] of FILES) {
    it(`a wrong line in ${name} costs only itself: the pid after it is held and stopped, and cleanup() says the line`, async () => {
      const before = await ownedChild();
      const after = await ownedChild();
      await withFake(async (sdk, dir, cleanup) => {
        const file = join(dir, name);
        writeFileSync(file, `${String(before.pid)}\n12x\n${String(after.pid)}\n`);
        await afterScanTicks();
        // The file is emptied: what follows is what the TIMER's scan saw, not a
        // reading of held() or cleanup() of their own.
        writeFileSync(file, '');
        const held = await sdk.held();
        expect(held[kind].map((w) => w.pid)).toEqual([before.pid, after.pid]);
        expect(held[otherKind]).toEqual([]);
        // stop() reaches both, the one after the wrong line included.
        await sdk.stop();
        await Promise.all([before.exited, after.exited]);
        expect(cleanup).toThrow(
          `fake MXC SDK: the scan of its pid files met an error, and does not watch what it names: ${file}, line 2: not a pid: "12x"`,
        );
        expect(existsSync(dir)).toBe(false);
      });
    }, 30_000);
  }

  for (const [name, , otherName, otherKind] of FILES) {
    it(`${name} that does not read costs only itself: the pids of ${otherName} are held and stopped, and cleanup() says the file`, async () => {
      const a = await ownedChild();
      const b = await ownedChild();
      await withFake(async (sdk, dir, cleanup) => {
        // A folder where the file should be: readFileSync answers EISDIR.
        const file = join(dir, name);
        mkdirSync(file);
        writeFileSync(join(dir, otherName), `${String(a.pid)}\n${String(b.pid)}\n`);
        await afterScanTicks();
        const held = await sdk.held();
        expect(held[otherKind].map((w) => w.pid)).toEqual([a.pid, b.pid]);
        await sdk.stop();
        await Promise.all([a.exited, b.exited]);
        expect(cleanup).toThrow(
          `fake MXC SDK: the scan of its pid files met an error, and does not watch what it names: ${file}: EISDIR`,
        );
        expect(existsSync(dir)).toBe(false);
      });
    }, 30_000);
  }

  it('a line still being written is no wrong line: nothing is held, and cleanup() is silent', async () => {
    const child = await ownedChild();
    await withFake(async (sdk, dir, cleanup) => {
      // The pid of a child of this test, without its line end yet.
      writeFileSync(join(dir, 'spawned.txt'), String(child.pid));
      await afterScanTicks();
      expect(await sdk.held()).toEqual({ brokers: [], hosts: [] });
      expect(cleanup).not.toThrow();
      expect(existsSync(dir)).toBe(false);
    });
  });
});
