// Le scan des pids du faux SDK MXC tourne dans un minuteur (#1278). Un fichier
// de pids faux ne doit pas sortir de là comme une erreur non rattrapée du
// worker, sans nommer le test : il est gardé, et `cleanup()` le lève.
//
// Rien n'est lancé ici : le faux n'écrit que des fichiers tant que personne ne
// charge son paquet, sur toute plateforme.

import { describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeMxcSdk } from '../fake-mxc-sdk';

/** Laisse passer au moins un tour du scan (toutes les 25 ms). */
async function afterScanTicks(): Promise<void> {
  // Les minuteurs de Node partent dans l'ordre de leur échéance : celui du scan,
  // armé à la création du faux pour 25 ms, part avant ce délai de 200 ms.
  await new Promise((r) => setTimeout(r, 200));
}

describe('the fake MXC SDK scanning its pid files in a timer (#1278)', () => {
  for (const name of ['spawned.txt', 'brokers.txt']) {
    it(`a wrong line in ${name} is kept by the scan and said by cleanup(), once its work is done`, async () => {
      const sdk = fakeMxcSdk('refuse');
      const dir = dirname(sdk.sdkFrom);
      const file = join(dir, name);
      writeFileSync(file, '41\n12x\n');
      await afterScanTicks();
      // The file is put right again: what cleanup() says is what the scan SAW,
      // not a reading of its own.
      writeFileSync(file, '');
      expect(() => sdk.cleanup()).toThrow(
        `fake MXC SDK: a pid file it watches is wrong, its watch stopped there: ${file}, line 2: not a pid: "12x"`,
      );
      expect(existsSync(dir)).toBe(false);
    });
  }

  it('a scan that saw only whole pids, or nothing, leaves cleanup() silent', async () => {
    const sdk = fakeMxcSdk('refuse');
    const dir = dirname(sdk.sdkFrom);
    // A line still being written is not a wrong line.
    writeFileSync(join(dir, 'spawned.txt'), '12');
    await afterScanTicks();
    expect(() => sdk.cleanup()).not.toThrow();
    expect(existsSync(dir)).toBe(false);
  });
});
