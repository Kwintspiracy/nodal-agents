// up-preflight.test.ts — `up` demande les binaires AVANT tout le reste (#247).
//
// Le détecteur avait ses propres cas, et personne ne prouvait qu'il était
// BRANCHÉ : `runUp` pouvait cesser de l'appeler, ou l'appeler trop tard, sans
// qu'un test rougisse (constat de revue, passe 1).
//
// L'ordre est prouvé sans compter les appels (invariant #5). `readConfig` est
// remplacé par une sentinelle qui LÈVE : si la lecture de config arrivait avant
// le contrôle des binaires, c'est cette erreur-là qui sortirait de `runUp`. Le
// premier cas obtient le message des binaires, donc le contrôle est bien passé
// en premier ; le second obtient la sentinelle, donc une installation saine
// n'est pas bloquée et l'exécution continue après.

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { rmSync } from 'node:fs';
import type * as BinariesModule from '../lib/embedded-postgres-binaries.ts';
import type * as ConfigModule from '../lib/config.ts';

// ── Un dossier Nodal et un profil à part (#1251) ─────────────────────────────
//
// Une installation saine passe le contrôle des binaires, puis `up` ouvre son
// dossier et y prend le verrou de démarrage AVANT de lire la config : sans ceci,
// ces deux gestes visaient le `~/.nodalai` et le registre de la machine qui
// lance la suite. Posé avant le chargement de config.ts, qui lit le dossier une
// fois.
const isolated = await vi.hoisted(async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-up-preflight-'));
  mkdirSync(join(root, 'user'));
  process.env['NODALAI_HOME'] = join(root, 'home');
  process.env['USERPROFILE'] = join(root, 'user');
  process.env['HOME'] = join(root, 'user');
  return root;
});
afterAll(() => rmSync(isolated, { recursive: true, force: true }));

// ── Mocks (hissés avant les imports) ─────────────────────────────────────────

// `up` ouvre le dossier de Nodal (registre, création, droits) AVANT de lire la
// config : celui de ce fichier est temporaire, jamais celui de la personne
// (config.ts lit NODALAI_HOME une fois, au chargement ; le registre des
// instances vit sous le dossier personnel).
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-up-preflight-'));
  process.env['NODALAI_HOME'] = join(root, 'home');
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
});

vi.mock('../lib/embedded-postgres-binaries.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof BinariesModule>();
  return {
    ...actual,
    probeEmbeddedPostgres: vi.fn(),
    hydrateEmbeddedPostgres: vi.fn(),
    // No platform package: the Windows VC++ step (0b) has nothing to touch,
    // so the test never writes next to a real postgres.exe.
    loadPlatformBinaries: vi.fn(async () => null),
  };
});

/** Ce que `readConfig` lève : reconnaissable, et impossible à confondre. */
const CONFIG_SENTINEL = 'CONFIG_WAS_READ_BEFORE_THE_BINARIES_WERE_CHECKED';

vi.mock('../lib/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return {
    ...actual,
    readConfig: vi.fn(() => {
      throw new Error(CONFIG_SENTINEL);
    }),
  };
});

// ── Imports (après les mocks) ────────────────────────────────────────────────

import {
  probeEmbeddedPostgres,
  hydrateEmbeddedPostgres,
  EmbeddedPostgresUnavailableError,
  type BinariesVerdict,
} from '../lib/embedded-postgres-binaries.ts';
import { runUp } from '../commands/up.ts';

const mockProbe = vi.mocked(probeEmbeddedPostgres);
const mockHydrate = vi.mocked(hydrateEmbeddedPostgres);

const GATE_MESSAGE =
  "npm's install-script gate skipped @embedded-postgres/linux-x64, so 14 library links the database needs were never created.\n" +
  'Approve that one package and install again:\n\n' +
  '  npm approve-scripts @embedded-postgres/linux-x64\n' +
  '  npm install -g nodal-agents@latest';

const GATED: BinariesVerdict = {
  ok: false,
  reason: 'HYDRATION_SKIPPED',
  packageName: '@embedded-postgres/linux-x64',
  missing: ['/opt/pg/native/lib/libpq.so'],
  message: GATE_MESSAGE,
};

beforeEach(() => {
  mockProbe.mockReset();
  mockHydrate.mockReset().mockResolvedValue({ created: [], failed: [] });
});

describe('up refuses to start on missing database binaries @cap:installer-et-demarrer/moteur', () => {
  it('stops with the probe’s own message, before the config is even read', async () => {
    mockProbe.mockResolvedValue(GATED);

    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(EmbeddedPostgresUnavailableError);
    const failure = err as EmbeddedPostgresUnavailableError;
    // Le message sort TEL QUEL : `index.ts` l'imprime derrière « Error: » et
    // sort en code non nul. Rien n'est reformulé en route.
    expect(failure.message).toBe(GATE_MESSAGE);
    expect(failure.reason).toBe('HYDRATION_SKIPPED');
    expect(failure.message).not.toContain(CONFIG_SENTINEL);
  });

  // 0.9.7: npm 11.17+ skips install scripts, so Nodal creates the links itself.
  it('links the install script never created are created by up, which then carries on', async () => {
    mockProbe.mockResolvedValueOnce(GATED).mockResolvedValueOnce({
      ok: true,
      packageName: '@embedded-postgres/linux-x64',
    });

    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );

    // The sentinel: the install was read again after the hydration, found
    // complete, and up went on to the config.
    expect((err as Error).message).toBe(CONFIG_SENTINEL);
  });

  it('a link up cannot create stops it with HYDRATION_FAILED, before the config', async () => {
    mockProbe.mockResolvedValue(GATED);
    mockHydrate.mockRejectedValue(
      new EmbeddedPostgresUnavailableError(
        'HYDRATION_FAILED',
        'Embedded Postgres cannot start: Nodal could not create 1 library link the database needs.\n' +
          '  /opt/pg/native/lib/libpq.so: EACCES',
      ),
    );

    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(EmbeddedPostgresUnavailableError);
    expect((err as EmbeddedPostgresUnavailableError).reason).toBe('HYDRATION_FAILED');
    expect((err as Error).message).toContain('libpq.so: EACCES');
  });

  it('a complete install is not blocked: up carries on past the check', async () => {
    mockProbe.mockResolvedValue({ ok: true, packageName: '@embedded-postgres/linux-x64' });

    const err = await runUp().then(
      () => null,
      (e: unknown) => e,
    );

    // La sentinelle, donc `up` a dépassé le contrôle et a atteint la config.
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(CONFIG_SENTINEL);
    expect(err).not.toBeInstanceOf(EmbeddedPostgresUnavailableError);
  });
});
