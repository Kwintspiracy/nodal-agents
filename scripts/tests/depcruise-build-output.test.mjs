// depcruise-build-output.test.mjs — la porte d'architecture juge le code
// SOURCE : une sortie de build n'entre jamais dans son graphe.
//
// Défaut (#1305, point 11) : après un `pnpm build`, `pnpm deps:check` rougissait
// sur `only-db-imports-pg: apps/cli/dist/index.js → node_modules/…/pg`. Le
// bundle tsup de la CLI est une sortie de build, pas du code ; la CI ne le
// voyait pas parce que son job `checks` ne construit rien, et
// `release:check` passait vert au premier tour dans un worktree neuf, rouge au
// second.
//
// Le mécanisme est UNE définition de « sortie de build » dans
// .dependency-cruiser.cjs (`options.exclude.path`), pas une exception pour un
// fichier ou pour une règle. Ce test lit CETTE définition et la prouve à trois
// niveaux :
//   1. une table de chemins, contre le motif lui-même ;
//   2. dependency-cruiser lui-même, sur un petit arbre jetable, AVANT et APRÈS
//      un « build » : le même graphe, et la même violation d'une vraie règle
//      du dépôt (only-db-imports-pg), rouge dans les deux états ;
//   3. aucun fichier SUIVI par git n'est sous un dossier exclu : la définition
//      ne cache aucun code source du dépôt.
//
// Lancer depuis la racine : pnpm test:scripts

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cruise } from 'dependency-cruiser';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const config = require(join(repoRoot, '.dependency-cruiser.cjs'));

const excludePath = config.options.exclude.path;
const motif = new RegExp(excludePath);

describe('dependency-cruiser exclude: build output is not source', () => {
  it('is a single definition, a string pattern', () => {
    // Deux motifs séparés (un par dossier de build) seraient la dérive que ce
    // test garde : la prochaine sortie de build s'ajouterait à un seul des deux.
    expect(typeof excludePath).toBe('string');
  });

  describe('the pattern, path by path', () => {
    const exclus = [
      // Sortie de build d'une app, d'un paquet, d'un paquet imbriqué.
      ['apps/cli/dist/index.js', 'tsup output of an app'],
      ['apps/runner/dist/server.js', 'tsup output of another app'],
      ['packages/db/dist/index.js', 'build output of a package'],
      ['packages/adapters/mcp/dist/index.js', 'build output of a nested package'],
      ['packages/adapters/mcp/dist/deep/chunk-1.js', 'a file deep inside a build output'],
      ['apps/web/.next/server/app/page.js', 'next output'],
      ['apps/web/.next-studio/server/app/page.js', 'next output of the bench studio'],
      ['apps/docs/out/index.html', 'static export of the docs site'],
      // Next `output: 'standalone'` (le pack l'utilise) copie un node_modules
      // DANS la sortie de build : c'est encore de la sortie de build.
      [
        'apps/web/.next/standalone/node_modules/x/dist/index.js',
        'a node_modules copied inside next standalone output',
      ],
      [
        'apps/web/.next/standalone/node_modules/.pnpm/y@1.0.0/node_modules/y/index.js',
        'a pnpm store copied inside next standalone output',
      ],
      // LIMITE assumée : un dossier de SOURCE qui porterait un de ces noms est
      // jeté lui aussi. Ce n'est pas le motif qui l'en empêche, c'est le test
      // « aucun fichier suivi par git n'est caché », plus bas.
      ['apps/cli/src/dist/index.ts', 'a SOURCE folder named dist (the limit, guarded below)'],
      // Une importation de next-env.d.ts avant tout build : non résolue, elle
      // garde pour nom le chemin écrit depuis la racine de l'app.
      ['./.next/dev/types/routes.d.ts', 'what next-env.d.ts imports, before a build'],
    ];
    for (const [chemin, pourquoi] of exclus) {
      it(`drops ${chemin} (${pourquoi})`, () => {
        expect(motif.test(chemin)).toBe(true);
      });
    }

    const gardes = [
      // Un module d'un paquet npm est une FEUILLE du graphe : les règles qui
      // visent un paquet (only-db-imports-pg) en ont besoin. Un `dist/` d'un
      // paquet npm ne doit donc jamais être exclu.
      [
        'node_modules/.pnpm/pg@8.20.0/node_modules/pg/esm/index.mjs',
        'a pg module, the target of only-db-imports-pg',
      ],
      [
        'node_modules/.pnpm/vitest@4.0.0/node_modules/vitest/dist/index.js',
        'an npm package whose entry is under dist/',
      ],
      ['node_modules/some-pkg/dist/index.js', 'an npm package, flat node_modules'],
      ['node_modules/.pnpm/x@1.0.0/node_modules/x/dist/deep/y.js', 'a deep file of an npm dist/'],
      ['apps/cli/node_modules/some-pkg/dist/index.js', 'an npm package under a workspace'],
      [
        'node_modules/.pnpm/y@1.0.0/node_modules/y/out/index.js',
        'an npm package with an out/ folder',
      ],
      // Le code source.
      ['apps/cli/src/index.ts', 'an app source file'],
      ['packages/db/src/schema/index.ts', 'a package source file'],
      ['packages/adapters/mcp/src/index.ts', 'a nested package source file'],
      ['apps/cli/tsup.config.ts', 'a build config, which is source'],
      // Un nom qui contient « dist » ou « out » sans être un dossier de build.
      ['packages/shared/src/dist-utils.ts', 'a file whose name starts with dist'],
      ['packages/shared/src/distance.ts', 'a file whose name starts with dist'],
      ['packages/shared/src/redist/index.ts', 'a folder whose name ends with dist'],
      ['packages/shared/src/outbox.ts', 'a file whose name starts with out'],
      ['apps/runner/src/delivery/outbox.ts', 'a source file named outbox'],
      ['packages/shared/src/layout.out.ts', 'a file with out inside its name'],
      ['packages/shared/src/workout/index.ts', 'a folder whose name ends with out'],
      ['packages/shared/src/dist.ts', 'a file named dist, not a folder'],
      ['apps/web/src/next/page.tsx', 'a folder named next, not .next'],
      ['./src/dist.ts', 'a relative name that is not a build folder'],
    ];
    for (const [chemin, pourquoi] of gardes) {
      it(`keeps ${chemin} (${pourquoi})`, () => {
        expect(motif.test(chemin)).toBe(false);
      });
    }
  });

  describe('dependency-cruiser itself, on a throwaway tree, before and after a build', () => {
    let racine;

    const sources = {
      'apps/a/src/index.ts': "import './util';\n",
      'apps/a/src/util.ts': 'export const u = 1;\n',
      // La violation voulue : une app importe pg elle-même.
      'apps/a/src/bad.ts': "import 'pg';\nimport './util';\n",
      'packages/p/src/index.ts': "import 'npm-pkg';\n",
      'packages/shared/src/index.ts': 'export const s = 1;\n',
      'packages/adapters/n/src/index.ts': "import '../../../shared/src/index';\n",
      // Écrit par Next, suivi par git : il importe ce que le build produira.
      'apps/web/next-env.d.ts': 'import "./.next/dev/types/routes.d.ts";\n',
      // Deux paquets npm, dont l'entrée est sous dist/ : des FEUILLES à garder.
      'node_modules/npm-pkg/package.json': JSON.stringify({
        name: 'npm-pkg',
        main: 'dist/index.js',
      }),
      'node_modules/npm-pkg/dist/index.js': 'export const x = 1;\n',
      'node_modules/pg/package.json': JSON.stringify({ name: 'pg', main: 'dist/index.js' }),
      'node_modules/pg/dist/index.js': 'export const pg = 1;\n',
    };
    // Ce qu'un build ajoute : un bundle qui importe pg (la CLI réelle), une
    // sortie par paquet, imbriqué compris, Next et l'export du site.
    const build = {
      'apps/a/dist/index.js': "import 'pg';\nimport '../src/util';\n",
      'packages/p/dist/index.js': "import 'npm-pkg';\n",
      'packages/adapters/n/dist/index.js': 'export const n = 1;\n',
      'apps/web/.next/server/page.js': "import 'pg';\n",
      'apps/web/.next/dev/types/routes.d.ts': 'export {};\n',
      // La sortie standalone de Next : un node_modules DANS la sortie de build.
      'apps/web/.next/standalone/node_modules/x/dist/index.js': "import 'pg';\n",
      'apps/web/.next-studio/server/page.js': 'export const w = 1;\n',
      'apps/docs/out/index.js': 'export const d = 1;\n',
    };

    const ecrire = (fichiers) => {
      for (const [chemin, contenu] of Object.entries(fichiers)) {
        const cible = join(racine, chemin);
        mkdirSync(dirname(cible), { recursive: true });
        writeFileSync(cible, contenu);
      }
    };

    // Le moteur, avec la définition ET les règles du dépôt.
    const juger = async () => {
      const cwd = process.cwd();
      process.chdir(racine);
      try {
        const { output } = await cruise(['apps', 'packages'], {
          validate: true,
          ruleSet: { forbidden: config.forbidden },
          exclude: config.options.exclude,
          doNotFollow: config.options.doNotFollow,
        });
        return {
          modules: output.modules.map((m) => m.source).sort(),
          erreurs: output.summary.violations
            .filter((v) => v.rule.severity === 'error')
            .map((v) => `${v.rule.name}: ${v.from} -> ${v.to}`)
            .sort(),
        };
      } finally {
        process.chdir(cwd);
      }
    };

    beforeAll(() => {
      racine = mkdtempSync(join(tmpdir(), 'depcruise-build-output-'));
      ecrire(sources);
    });

    afterAll(() => {
      rmSync(racine, { recursive: true, force: true });
    });

    it('judges the same graph before and after a build, and the real rule is red in both', async () => {
      const avant = await juger();
      ecrire(build);
      const apres = await juger();

      const attendu = [
        'apps/a/src/bad.ts',
        'apps/web/next-env.d.ts',
        'apps/a/src/index.ts',
        'apps/a/src/util.ts',
        'node_modules/npm-pkg/dist/index.js',
        'node_modules/pg/dist/index.js',
        'packages/adapters/n/src/index.ts',
        'packages/p/src/index.ts',
        'packages/shared/src/index.ts',
      ].sort();
      expect(avant.modules).toEqual(attendu);
      expect(apres.modules).toEqual(attendu);

      // La règle visée par le défaut reste armée : la violation du code
      // source est dite avant comme après, et le bundle n'en ajoute aucune.
      const violation = ['only-db-imports-pg: apps/a/src/bad.ts -> node_modules/pg/dist/index.js'];
      expect(avant.erreurs).toEqual(violation);
      expect(apres.erreurs).toEqual(violation);
    });
  });

  it('hides no file tracked by git: a source folder never takes a build-output name (the limit of the pattern)', () => {
    const suivis = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    expect(suivis.length).toBeGreaterThan(1000);
    const caches = suivis.filter((f) => motif.test(f));
    expect(caches).toEqual([]);
  });
});
