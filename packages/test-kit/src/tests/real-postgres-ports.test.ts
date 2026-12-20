// real-postgres-ports.test.ts — un cluster de test ne prend JAMAIS un port de
// l'installation (issue #130).
//
// Pourquoi cela compte, et pourquoi la réparation est ici plutôt que dans
// `nodal-agents up` : un postmaster de test survivant assis sur le port
// Postgres du poste de travail est un ÉTRANGER pour `up`, dont la preuve de
// propriété passe par le data dir de l'installation. `up` refuse alors de
// démarrer, et il a raison de refuser — `apps/cli/src/lib/orphans.ts` existe
// parce qu'une table de processus ne peut pas dire à qui appartient un cluster,
// et cette leçon a coûté une base vivante le 14/09/2026. On rend donc la
// collision impossible, au lieu d'apprendre au lanceur à tuer ce qu'il croit
// reconnaître.

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALLED_PORTS_ENV, installedPorts, portsInConfig } from '../installed-ports';
import { SHARED_TMPDIR_ENV } from '../shared-tmpdir';
import { TEST_RUN_DIR_ENV, TEST_RUN_PREFIX } from '../test-run-dir';
import {
  bindableOnLoopbacks,
  pickFreePort,
  readEphemeralRanges,
  releaseTestPorts,
  systemEphemeralRanges,
  TEST_PORT_RANGE,
} from '../test-ports';

const roots: string[] = [];

function aConfig(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-ports-test-'));
  roots.push(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, contents, 'utf-8');
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('portsInConfig', () => {
  it('rend les ports déclarés par l’installation', () => {
    const path = aConfig(
      JSON.stringify({ ports: { web: 3000, runner: 3001, postgres: 25444 }, bind: 'lan' }),
    );
    expect(portsInConfig(path).sort((a, b) => a - b)).toEqual([3000, 3001, 25444]);
  });

  it('rend une liste vide quand il n’y a pas d’installation à protéger', () => {
    expect(portsInConfig(join(tmpdir(), 'nodal-ports-absent', 'config.json'))).toEqual([]);
    expect(portsInConfig(aConfig('pas du json'))).toEqual([]);
    expect(portsInConfig(aConfig('{}'))).toEqual([]);
  });

  it('ignore ce qui n’est pas un numéro de port', () => {
    expect(
      portsInConfig(aConfig(JSON.stringify({ ports: { web: '3000', pg: 0, ok: 25444 } }))),
    ).toEqual([25444]);
  });
});

// Un fichier de test tourne dans un profil factice : il ne lit pas la
// configuration de la personne. La base commune la lit avant tout test et ne
// lui passe que les numéros (installed-ports.ts).
describe('installedPorts', () => {
  it('rend les numéros que la base a lus, sans lire aucun fichier', () => {
    expect(installedPorts({ [INSTALLED_PORTS_ENV]: '3000,3001,25444' })).toEqual([
      3000, 3001, 25444,
    ]);
    expect(installedPorts({ [INSTALLED_PORTS_ENV]: '' })).toEqual([]);
  });

  it('refuse, en le disant, une configuration qui ne les a pas passés', () => {
    expect(() => installedPorts({})).toThrow(
      `${INSTALLED_PORTS_ENV} is not set: the installation's ports are read by vitest.base.ts`,
    );
  });

  it('dans ce processus de test, la base les a passés', () => {
    expect(process.env[INSTALLED_PORTS_ENV]).toBeDefined();
  });

  // Un `globalSetup` tourne dans le processus PRINCIPAL de vitest, que
  // `test.env` n'atteint pas : le Postgres partagé des projets `.pg` y lisait
  // les ports et levait (mesure du 20/12, lots runner et db sous Linux). La base
  // les pose donc sur l'environnement du processus qui la charge.
  const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'base-global-setup');
  const VITEST_BIN = join(
    dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
    'vitest.mjs',
  );
  /** What the main process of a vitest run merging the base hands to its globalSetup. */
  const seenByGlobalSetup = (env: NodeJS.ProcessEnv): Record<string, string | null> => {
    // The nested run writes no report into the outer run's (CI) directory.
    const own: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' };
    delete own['NODAL_VITEST_REPORT_DIR'];
    const r = spawnSync(
      process.execPath,
      [VITEST_BIN, 'run', '--root', FIXTURE, '--config', join(FIXTURE, 'vitest.config.ts')],
      { cwd: FIXTURE, env: own, encoding: 'utf8', windowsHide: true, timeout: 50_000 },
    );
    const output = `${r.stdout}${r.stderr}`;
    expect(r.status, output).toBe(0);
    const line = /BASE_RUN_VALUES (.*)/.exec(output);
    expect(line, output).not.toBeNull();
    return JSON.parse(line![1]!) as Record<string, string | null>;
  };

  const homeWithPorts = (): string => {
    const home = mkdtempSync(join(tmpdir(), 'nodal-base-home-'));
    roots.push(home);
    mkdirSync(join(home, '.nodalai'));
    writeFileSync(
      join(home, '.nodalai', 'config.json'),
      JSON.stringify({ ports: { web: 3000, runner: 3001, postgres: 25444 } }),
    );
    return home;
  };

  it('le processus principal d’un run qui fusionne la base, celui des globalSetup, reçoit les ports de l’installation et le dossier temporaire du passage', () => {
    const home = homeWithPorts();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    delete env[INSTALLED_PORTS_ENV];
    delete env[SHARED_TMPDIR_ENV];
    const seen = seenByGlobalSetup(env);
    expect({ ports: seen['ports'], shared: seen['shared'] }).toEqual({
      ports: '3000,3001,25444',
      shared: tmpdir(),
    });
    // Its own run folder, in that temporary directory, gone once the run is over.
    expect(dirname(seen['run']!)).toBe(tmpdir());
    expect(basename(seen['run']!)).toMatch(new RegExp(`^${TEST_RUN_PREFIX}`));
    expect(existsSync(seen['run']!)).toBe(false);
  });

  it('un vitest lancé par un test garde les valeurs du passage, sans relire son profil à lui', () => {
    const home = homeWithPorts();
    const outer = mkdtempSync(join(tmpdir(), 'nodal-outer-run-'));
    roots.push(outer);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      [INSTALLED_PORTS_ENV]: '25444',
      [SHARED_TMPDIR_ENV]: outer,
    };
    const seen = seenByGlobalSetup(env);
    expect({ ports: seen['ports'], shared: seen['shared'] }).toEqual({
      ports: '25444',
      shared: outer,
    });
    // Its run folder is its own, never the outer run's, and goes with it.
    expect(seen['run']).not.toBe(process.env[TEST_RUN_DIR_ENV]);
    expect(dirname(seen['run']!)).toBe(outer);
    expect(readdirSync(outer)).toEqual([]);
  });
});

// Le port qu'on donne à un test (`test-ports.ts`) : dans la plage de test,
// hors des plages éphémères du système, hors de la liste à éviter, libre sur
// les deux adresses locales, et jamais à deux processus en même temps.
describe('pickFreePort', () => {
  const reservations = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'nodal-test-ports-'));
    roots.push(dir);
    return dir;
  };
  afterEach(() => releaseTestPorts());

  it('tire dans la plage de test, jamais dans une plage éphémère du système', async () => {
    const deps = {
      range: { first: 30_000, last: 30_099 },
      ephemeral: () => [{ first: 30_000, last: 30_089 }],
      bindable: async () => true,
      reservations: reservations(),
    };
    const ports: number[] = [];
    for (let i = 0; i < 10; i++) ports.push(await pickFreePort([], deps));
    expect(ports.sort((a, b) => a - b)).toEqual([
      30_090, 30_091, 30_092, 30_093, 30_094, 30_095, 30_096, 30_097, 30_098, 30_099,
    ]);
    await expect(pickFreePort([], deps)).rejects.toThrow(
      /REAL_POSTGRES_NO_PORT: no port for a test in 30000-30099, out of the system's ephemeral ranges \(30000-30089\)/,
    );
  });

  it('avec les plages que CE système déclare : aucun port tiré n’y tombe', async () => {
    const ranges = systemEphemeralRanges();
    expect(ranges.length).toBeGreaterThan(0);
    const dir = reservations();
    for (let i = 0; i < 20; i++) {
      const port = await pickFreePort([], { reservations: dir });
      expect(port).toBeGreaterThanOrEqual(TEST_PORT_RANGE.first);
      expect(port).toBeLessThanOrEqual(TEST_PORT_RANGE.last);
      expect(ranges.filter((r) => port >= r.first && port <= r.last)).toEqual([]);
    }
  });

  it('ne rend aucun port de la liste à éviter', async () => {
    const deps = {
      range: { first: 30_000, last: 30_004 },
      ephemeral: () => [],
      bindable: async () => true,
      reservations: reservations(),
    };
    const avoid = [30_000, 30_001, 30_003];
    const got = [await pickFreePort(avoid, deps), await pickFreePort(avoid, deps)];
    expect(got.sort((a, b) => a - b)).toEqual([30_002, 30_004]);
    await expect(pickFreePort(avoid, deps)).rejects.toThrow(/REAL_POSTGRES_NO_PORT/);
  });

  it('refuse un port qu’un programme écoute, sur 127.0.0.1 comme sur ::1', async () => {
    for (const host of ['127.0.0.1', '::1']) {
      const srv = createServer();
      const listening = await new Promise<boolean>((resolve) => {
        srv.once('error', () => resolve(false));
        srv.listen(0, host, () => resolve(true));
      });
      // Une machine sans ::1 : personne ne peut y écouter, rien à prouver là.
      if (!listening) {
        expect(host).toBe('::1');
        continue;
      }
      const held = (srv.address() as AddressInfo).port;
      try {
        expect(await bindableOnLoopbacks(held)).toBe(false);
        const deps = {
          range: { first: held, last: held },
          ephemeral: () => [],
          reservations: reservations(),
        };
        await expect(pickFreePort([], deps)).rejects.toThrow(`refused: ${held} (held)`);
      } finally {
        await new Promise((r) => srv.close(r));
      }
      // Libéré, le même port est rendu.
      expect(
        await pickFreePort([], {
          range: { first: held, last: held },
          ephemeral: () => [],
          reservations: reservations(),
        }),
      ).toBe(held);
    }
  });

  it('jamais à deux processus : la réservation d’un processus vivant le refuse, celle d’un mort non', async () => {
    const dir = reservations();
    const deps = {
      range: { first: 30_500, last: 30_500 },
      ephemeral: () => [],
      bindable: async () => true,
      reservations: dir,
    };
    // Un autre processus de test, vivant (le parent de celui-ci), tient 30500.
    writeFileSync(join(dir, `30500.${process.ppid}`), '');
    await expect(pickFreePort([], deps)).rejects.toThrow('refused: 30500 (reserved)');
    expect(readdirSync(dir)).toEqual([`30500.${process.ppid}`]);
    // Le même port, réservé par un processus qui ne tourne plus : rendu.
    rmSync(join(dir, `30500.${process.ppid}`));
    const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }).pid!;
    writeFileSync(join(dir, `30500.${dead}`), '');
    expect(await pickFreePort([], deps)).toBe(30_500);
    expect(readdirSync(dir).sort()).toEqual([`30500.${dead}`, `30500.${process.pid}`].sort());
  });

  it('jamais deux fois au même processus, et rendu à sa sortie', async () => {
    const dir = reservations();
    const deps = {
      range: { first: 30_600, last: 30_600 },
      ephemeral: () => [],
      bindable: async () => true,
      reservations: dir,
    };
    expect(await pickFreePort([], deps)).toBe(30_600);
    await expect(pickFreePort([], deps)).rejects.toThrow('refused: 30600 (reserved)');
    releaseTestPorts();
    expect(readdirSync(dir)).toEqual([]);
    expect(await pickFreePort([], deps)).toBe(30_600);
  });
});

describe('readEphemeralRanges', () => {
  const none = (): string => {
    throw new Error('not asked');
  };
  it('Linux : ip_local_port_range', () => {
    expect(readEphemeralRanges('linux', { run: none, read: () => '32768\t60999\n' })).toEqual([
      { first: 32_768, last: 60_999 },
    ]);
  });
  it('Windows : le début et le nombre, IPv4 et IPv6, quelle que soit la langue', () => {
    const out: Record<string, string> = {
      ipv4: 'Plage de ports dynamiques du protocole tcp\n---\nPort de démarrage : 49152\nNombre de ports : 16384\n',
      ipv6: 'Protocol tcp Dynamic Port Range\n---\nStart Port : 1025\nNumber of Ports : 3976\n',
    };
    expect(readEphemeralRanges('win32', { run: (_c, args) => out[args[1]!]!, read: none })).toEqual(
      [
        { first: 49_152, last: 65_535 },
        { first: 1_025, last: 5_000 },
      ],
    );
  });
  it('macOS : net.inet.ip.portrange', () => {
    expect(readEphemeralRanges('darwin', { run: () => '49152\n65535\n', read: none })).toEqual([
      { first: 49_152, last: 65_535 },
    ]);
  });
  it('toute lecture qui échoue est UNE erreur nommée, avec ce qui était lu et la cause', () => {
    const failing = (code: string) => (): string => {
      throw Object.assign(new Error(`${code}: test`), { code });
    };
    const cases: Array<[NodeJS.Platform, Parameters<typeof readEphemeralRanges>[1], string]> = [
      // une commande absente, en échec, hors délai
      [
        'win32',
        { run: failing('ENOENT'), read: none },
        'netsh int ipv4 show dynamicport tcp: failed (ENOENT: test)',
      ],
      [
        'win32',
        { run: failing('ETIMEDOUT'), read: none },
        'netsh int ipv4 show dynamicport tcp: failed (ETIMEDOUT: test)',
      ],
      [
        'darwin',
        { run: failing('EPERM'), read: none },
        'sysctl -n net.inet.ip.portrange.first net.inet.ip.portrange.last: failed (EPERM: test)',
      ],
      // un fichier illisible
      [
        'linux',
        { run: none, read: failing('EACCES') },
        '/proc/sys/net/ipv4/ip_local_port_range: failed (EACCES: test)',
      ],
      // une réponse qui n'est pas deux numéros de port
      ['linux', { run: none, read: () => '' }, '/proc/sys/net/ipv4/ip_local_port_range: gave ""'],
      ['linux', { run: none, read: () => '32768 99999' }, 'gave "32768 99999"'],
      ['linux', { run: none, read: () => '60999 32768' }, 'gave the range 60999-32768'],
      // un système sans moyen connu
      ['aix', { run: none, read: none }, 'aix: no known way to read its ephemeral ports'],
    ];
    for (const [platform, io, said] of cases) {
      let err: unknown = null;
      try {
        readEphemeralRanges(platform, io);
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toMatch(/^TEST_PORT_RANGE_UNREADABLE: /);
      expect((err as Error).message).toContain(said);
    }
  });
});
