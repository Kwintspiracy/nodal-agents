// process-watch-gate.test.ts — `watchProcess` refuse ce qui n'est pas un pid
// (#1278). C'est la porte par où passent tous les pids des tests : lus d'une
// ligne (`pidOfLine`), d'une valeur (`readCounter`, `readJsonObject`), ou
// donnés par Node.
//
// Ce qu'elle ferme, sous Unix : `process.kill(0, 0)` vise le GROUPE de
// processus, la veille d'un « pid 0 » disait « vivant » et son `kill()` aurait
// frappé le groupe, le worker vitest compris ; un nombre que `process.kill`
// refuse (au-delà de 2147483647, `ERR_INVALID_ARG_TYPE`) se lisait « mort ».
// Sous Windows, `OpenProcess(0)` échoue avec ERROR_INVALID_PARAMETER, que la
// veille lit « déjà mort ».
//
// Tests purs : la porte lève avant toute ouverture, sans processus ni koffi.
//
// Mutation vérifiée (annulée ensuite) : la porte retirée → les deux cas rouges.

import { describe, expect, it } from 'vitest';
import { MAX_PID, isPid, watchProcess } from '../process-watch';

const NOT_PIDS = [0, -1, -4242, 1.5, Number.NaN, Infinity, MAX_PID + 1, 1e21];

describe('watchProcess refuses what is not a pid (#1278)', () => {
  for (const platform of ['linux', 'win32'] as const) {
    it(`on ${platform}: 0, a negative, a fraction, NaN, Infinity, beyond 4294967295 — each refused, said with what it got`, async () => {
      for (const pid of NOT_PIDS) {
        await expect(watchProcess(pid, platform), String(pid)).rejects.toThrow(
          `watchProcess(${String(pid)}): not a pid (an integer from 1 to 4294967295)`,
        );
      }
    });
  }

  it('a pid is an integer from 1 to 4294967295, both ends included', () => {
    expect(isPid(1)).toBe(true);
    expect(isPid(MAX_PID)).toBe(true);
    expect(MAX_PID).toBe(4_294_967_295);
    for (const pid of NOT_PIDS) expect(isPid(pid), String(pid)).toBe(false);
  });
});
