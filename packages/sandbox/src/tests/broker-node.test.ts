// broker-node.test.ts — le Node dédié du courtier : téléchargé une fois,
// vérifié contre une somme SHA-256 ÉPINGLÉE DANS LE CODE (#628, D5 + P1-2),
// gardé SOUS LE DOSSIER DES SCRIPTS DU BAC À SABLE (hors des racines
// inscriptibles par une commande confinée) ; un échec se DIT avec un code,
// jamais un repli. Les téléchargements et la somme attendue sont injectés :
// ce test ne touche pas le réseau et sert un faux node.exe.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROKER_NODE_VERSION,
  BROKER_NODE_SHA256,
  BrokerNodeUnavailable,
  ensureBrokerNode,
  brokerNodeDir,
  readCachedSha,
  verifyPinnedNodeSync,
  pinnedBrokerNodeSha,
  type BrokerNodeDeps,
} from '../broker-node';

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nodal-brokernode-'));
  prev = process.env['NODALAI_SANDBOX_DIR'];
  // Le Node du courtier vit sous sandboxHostDir() ; on le redirige vers un
  // temporaire (comme le fait test-kit) pour ne pas écrire dans le vrai ~/.nodalai.
  process.env['NODALAI_SANDBOX_DIR'] = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env['NODALAI_SANDBOX_DIR'];
  else process.env['NODALAI_SANDBOX_DIR'] = prev;
  rmSync(dir, { recursive: true, force: true });
});

const FAKE = Buffer.from('fake node.exe bytes');
const FAKE_SHA = createHash('sha256').update(FAKE).digest('hex');
const ARCH = 'x64';

function deps(overrides: Partial<BrokerNodeDeps> = {}): BrokerNodeDeps {
  return {
    distBaseUrl: 'https://example.test/dist/',
    expectedSha256: FAKE_SHA,
    fetchBytes: async (url) => {
      expect(url).toBe(`https://example.test/dist/v${BROKER_NODE_VERSION}/win-x64/node.exe`);
      return FAKE;
    },
    ...overrides,
  };
}

describe('broker Node pin @cap:executer-une-commande/moteur', () => {
  it('la somme épinglée est un SHA-256 (64 hexa) pour chaque arch Windows', () => {
    for (const arch of ['win-x64', 'win-arm64'] as const) {
      expect(BROKER_NODE_SHA256[arch]).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('ensureBrokerNode @cap:executer-une-commande/moteur', () => {
  it('télécharge, vérifie la somme, et garde le node.exe sous le dossier du bac à sable', async () => {
    const path = await ensureBrokerNode(deps(), BROKER_NODE_VERSION, ARCH);
    expect(path).toBe(join(brokerNodeDir(BROKER_NODE_VERSION, ARCH), 'node.exe'));
    expect(path.toLowerCase()).toContain(join(dir, 'broker-node').toLowerCase());
    expect(existsSync(path)).toBe(true);
    expect(await readCachedSha(BROKER_NODE_VERSION, ARCH)).toBe(FAKE_SHA);
  });

  it('une somme qui ne correspond pas lève BrokerNodeUnavailable, et n’écrit rien', async () => {
    const bad = deps({ fetchBytes: async () => Buffer.from('tampered') });
    await expect(ensureBrokerNode(bad, BROKER_NODE_VERSION, ARCH)).rejects.toBeInstanceOf(
      BrokerNodeUnavailable,
    );
    expect(existsSync(join(brokerNodeDir(BROKER_NODE_VERSION, ARCH), 'node.exe'))).toBe(false);
  });

  it('réseau coupé : BrokerNodeUnavailable avec le code et l’erreur réelle', async () => {
    const offline = deps({
      fetchBytes: async () => {
        throw new Error('getaddrinfo ENOTFOUND nodejs.org');
      },
    });
    const err = await ensureBrokerNode(offline, BROKER_NODE_VERSION, ARCH).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrokerNodeUnavailable);
    expect((err as BrokerNodeUnavailable).code).toBe('SANDBOX_BROKER_NODE_UNAVAILABLE');
    expect((err as BrokerNodeUnavailable).message).toMatch(/ENOTFOUND nodejs\.org/);
  });

  it('un node.exe en cache dont la somme CORRESPOND n’est pas retéléchargé', async () => {
    await ensureBrokerNode(deps(), BROKER_NODE_VERSION, ARCH);
    let touched = false;
    const second = deps({
      fetchBytes: async () => {
        touched = true;
        return FAKE;
      },
    });
    const path = await ensureBrokerNode(second, BROKER_NODE_VERSION, ARCH);
    expect(existsSync(path)).toBe(true);
    expect(touched).toBe(false);
  });

  it('un node.exe ALTÉRÉ est écarté au lancement, puis retéléchargé (vérifié) à l’ouverture suivante', async () => {
    const path = await ensureBrokerNode(deps(), BROKER_NODE_VERSION, ARCH);
    writeFileSync(path, Buffer.from('tampered')); // réécrit
    expect(() => verifyPinnedNodeSync(path, FAKE_SHA)).toThrow(BrokerNodeUnavailable);
    expect(existsSync(path)).toBe(false); // écarté, jamais lancé
    let refetched = false;
    const again = deps({
      fetchBytes: async () => {
        refetched = true;
        return FAKE;
      },
    });
    await ensureBrokerNode(again, BROKER_NODE_VERSION, ARCH);
    expect(refetched).toBe(true);
    expect(await readCachedSha(BROKER_NODE_VERSION, ARCH)).toBe(FAKE_SHA);
  });
});

describe('verifyPinnedNodeSync @cap:executer-une-commande/moteur', () => {
  it('passe sur la somme épinglée ; lève BrokerNodeUnavailable si le fichier manque', () => {
    const path = join(dir, 'node.exe');
    writeFileSync(path, FAKE);
    expect(() => verifyPinnedNodeSync(path, FAKE_SHA)).not.toThrow();
    expect(existsSync(path)).toBe(true);
    expect(() => verifyPinnedNodeSync(join(dir, 'gone.exe'), FAKE_SHA)).toThrow(
      BrokerNodeUnavailable,
    );
  });

  it('le produit vérifie contre la somme épinglée de l’arch, pas contre une valeur reçue', () => {
    expect(pinnedBrokerNodeSha({}, 'x64')).toBe(BROKER_NODE_SHA256['win-x64']);
    expect(pinnedBrokerNodeSha({}, 'arm64')).toBe(BROKER_NODE_SHA256['win-arm64']);
  });
});

describe('ensureBrokerNode — a download nobody waits for anymore is stopped, and writes nothing (#1243) @cap:executer-une-commande/moteur', () => {
  /** A download that ends only when its signal is aborted, and says so. */
  function stalled(): { deps: BrokerNodeDeps; sawAbort: () => boolean; finish: () => void } {
    let aborted = false;
    let finish: () => void = () => undefined;
    return {
      deps: deps({
        fetchBytes: (_url, signal) =>
          new Promise<Uint8Array>((resolve, reject) => {
            finish = () => resolve(FAKE);
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(signal.reason);
            });
          }),
      }),
      sawAbort: () => aborted,
      finish: () => finish(),
    };
  }

  it('its only waiter leaves: the wait rejects with the reason, the download is aborted, no node.exe and no partial file', async () => {
    const d = stalled();
    const leave = new AbortController();
    const waiting = ensureBrokerNode(
      { ...d.deps, signal: leave.signal },
      BROKER_NODE_VERSION,
      ARCH,
    );
    leave.abort(new Error('released'));
    await expect(waiting).rejects.toThrow('released');
    await new Promise((r) => setTimeout(r, 20));
    expect(d.sawAbort()).toBe(true);
    const nodeDir = brokerNodeDir(BROKER_NODE_VERSION, ARCH);
    expect(existsSync(nodeDir) ? readdirSync(nodeDir) : []).toEqual([]);
  });

  it('one of two waiters leaves: the download goes on for the other one', async () => {
    const d = stalled();
    const leave = new AbortController();
    const leaving = ensureBrokerNode(
      { ...d.deps, signal: leave.signal },
      BROKER_NODE_VERSION,
      ARCH,
    );
    const staying = ensureBrokerNode(d.deps, BROKER_NODE_VERSION, ARCH);
    leave.abort(new Error('released'));
    await expect(leaving).rejects.toThrow('released');
    d.finish();
    expect(await staying).toBe(join(brokerNodeDir(BROKER_NODE_VERSION, ARCH), 'node.exe'));
    expect(d.sawAbort()).toBe(false);
  });
});

describe('ensureBrokerNode — a partial file left by a Nodal that died while downloading does not stay (#1243) @cap:executer-une-commande/moteur', () => {
  it("the next download removes a dead process's partial file, and leaves a live one's", async () => {
    const nodeDir = brokerNodeDir(BROKER_NODE_VERSION, ARCH);
    mkdirSync(nodeDir, { recursive: true });
    // A process that has ended: its partial file is an orphan.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(nodeDir, `node.exe.${dead}.part`), 'half');
    // This very process is alive: another download in progress, left alone.
    writeFileSync(join(nodeDir, `node.exe.${process.pid}.part.other`), 'not a partial name');
    writeFileSync(join(nodeDir, `node.exe.${process.ppid}.part`), 'live');
    await ensureBrokerNode(deps(), BROKER_NODE_VERSION, ARCH);
    expect(readdirSync(nodeDir).sort()).toEqual(
      ['node.exe', `node.exe.${process.pid}.part.other`, `node.exe.${process.ppid}.part`].sort(),
    );
  });
});
