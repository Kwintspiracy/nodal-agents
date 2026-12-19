// process-watch-gate.test.ts — `watchProcess` refuse ce qui n'est pas un pid
// du système, et sa veille Unix ne lit « mort » que ce que le système dit mort
// (#1278). C'est la porte par où passent tous les pids des tests : lus d'une
// ligne (`pidOfLine`), d'une valeur (`readCounter`, `readJsonObject`), ou
// donnés par Node.
//
// Ce qu'elle ferme, sous Unix : `process.kill(0, 0)` vise le GROUPE de
// processus, la veille d'un « pid 0 » disait « vivant » et son `kill()` aurait
// frappé le groupe, le worker vitest compris. Ce qu'est un pid dépend du
// système : hors Windows, ce que `process.kill` prend (1 à 2147483647 ; au-delà
// Node lève `ERR_INVALID_ARG_TYPE`, mesuré sur Node 26) ; sous Windows, un DWORD
// (1 à 4294967295). Sous Windows, `OpenProcess(0)` échoue avec
// ERROR_INVALID_PARAMETER, que la veille lit « déjà mort » (lu dans la doc).
//
// La veille Unix : ESRCH = mort, EPERM = vivant, toute autre erreur LEVÉE.
// Avant, tout sauf EPERM se lisait « mort », et `mustDie` réussissait sur un
// nombre que `process.kill` refusait.
//
// Tests purs : la porte lève avant toute ouverture, sans processus ni koffi ;
// la veille Unix est lue avec `process.kill` remplacé.
//
// Mutations vérifiées (annulées ensuite) :
//  - la porte retirée → les deux cas « refused » et le cas « outside Windows »
//    rouges ;
//  - une seule borne (4294967295) pour tous les systèmes → le cas « on linux »
//    et le cas « outside Windows » rouges ;
//  - la veille Unix remise à « tout sauf EPERM = mort » → le cas « any other
//    error » rouge.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { pidOfLine } from '../complete-lines';
import { isPid, maxPidOf, watchProcess } from '../process-watch';

const NOT_PIDS_ANYWHERE = [0, -1, -4242, 1.5, Number.NaN, Infinity, 4_294_967_296, 1e21];

describe('watchProcess refuses what is not a pid of its system (#1278)', () => {
  const bounds = { linux: 2_147_483_647, win32: 4_294_967_295 } as const;

  for (const platform of ['linux', 'win32'] as const) {
    it(`on ${platform}: 0, a negative, a fraction, NaN, Infinity, beyond ${String(bounds[platform])} — each refused, said with what it got`, async () => {
      const refused = [...NOT_PIDS_ANYWHERE, bounds[platform] + 1];
      for (const pid of refused) {
        await expect(watchProcess(pid, platform), String(pid)).rejects.toThrow(
          `watchProcess(${String(pid)}): not a pid on ${platform} (an integer from 1 to ${String(bounds[platform])})`,
        );
      }
    });
  }

  it('outside Windows a pid is what process.kill takes: 1 to 2147483647; 2147483648 and 4294967295 are not', async () => {
    expect(maxPidOf('linux')).toBe(2_147_483_647);
    expect(maxPidOf('darwin')).toBe(2_147_483_647);
    expect(isPid(1, 'linux')).toBe(true);
    expect(isPid(2_147_483_647, 'linux')).toBe(true);
    for (const pid of [2_147_483_648, 4_294_967_295]) {
      expect(isPid(pid, 'linux'), String(pid)).toBe(false);
      await expect(watchProcess(pid, 'linux'), String(pid)).rejects.toThrow(
        `watchProcess(${String(pid)}): not a pid on linux (an integer from 1 to 2147483647)`,
      );
      expect(() => pidOfLine('pids.txt', 1, String(pid), 'linux'), String(pid)).toThrow(
        `pids.txt, line 2: not a pid: "${String(pid)}"`,
      );
    }
    expect(pidOfLine('pids.txt', 0, '2147483647', 'linux')).toBe(2_147_483_647);
  });

  it('on Windows a pid is a DWORD: 2147483648 and 4294967295 are pids, 4294967296 is not', () => {
    expect(maxPidOf('win32')).toBe(4_294_967_295);
    for (const pid of [1, 2_147_483_648, 4_294_967_295]) {
      expect(isPid(pid, 'win32'), String(pid)).toBe(true);
      expect(pidOfLine('pids.txt', 0, String(pid), 'win32')).toBe(pid);
    }
    for (const pid of NOT_PIDS_ANYWHERE) expect(isPid(pid, 'win32'), String(pid)).toBe(false);
  });
});

describe('the Unix watch reads dead only what the system says is gone (#1278)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** `process.kill` remplacé : il lève une erreur de code `code` pour le pid 4242. */
  function killThrows(code: string): void {
    vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid !== 4242) throw new Error(`unexpected process.kill(${String(pid)})`);
      throw Object.assign(new Error(`kill ${code}`), { code });
    });
  }

  it('ESRCH: no such process, so dead', async () => {
    killThrows('ESRCH');
    const watch = await watchProcess(4242, 'linux');
    expect(watch.alive()).toBe(false);
    expect(watch.kill()).toBe(false);
  });

  it('EPERM: it exists and is not ours, so alive', async () => {
    killThrows('EPERM');
    const watch = await watchProcess(4242, 'linux');
    expect(watch.alive()).toBe(true);
  });

  it('a signal 0 that succeeds: alive', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const watch = await watchProcess(4242, 'linux');
    expect(watch.alive()).toBe(true);
  });

  it('any other error is raised by alive() and kill(), never read as dead', async () => {
    for (const code of ['ERR_INVALID_ARG_TYPE', 'EINVAL', 'EIO']) {
      killThrows(code);
      const watch = await watchProcess(4242, 'linux');
      expect(() => watch.alive(), code).toThrow(
        `watchProcess(4242): process.kill(4242, 0) failed: ${code}: kill ${code}`,
      );
      expect(() => watch.kill(), code).toThrow(`process.kill(4242, 0) failed: ${code}`);
      vi.restoreAllMocks();
    }
  });
});
