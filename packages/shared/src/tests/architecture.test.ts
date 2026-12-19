// @nodal-agents/shared — architecture invariant tests.
//
// This package had NO architecture test. That gap is how a personal agent slug
// reached shipped source: the guard existed in 15 packages and this was not one
// of them, so nothing looked at it. Wiring it up is the point of
// @nodal-agents/test-kit — one scanner, every package, no local copies to drift.

import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scanForAgentSlugs,
  scanForHardcodedUuids,
  scanForDbDriverImports,
  scanForUserFacingStrings,
  assertNoViolations,
  scanForProjectKeyCopies,
  scanForMcpToolPrefixCopies,
  scanForNodalHomeCopies,
  scanForOwnServerByName,
  scanForEmbeddedDbClientNames,
  scanForGitSpawnOutsideLauncher,
  scanForWindowsDetachedSpawns,
  EXECUTABLE_SOURCE_EXTENSIONS,
} from '@nodal-agents/test-kit';

const srcDir = join(fileURLToPath(import.meta.url), '..', '..');

describe('architecture invariants', () => {
  it('no agent or server slug hardcoded in source (invariant #1)', () => {
    assertNoViolations('slugs d\u2019agent', scanForAgentSlugs({ srcDir }));
  });

  it('no per-user UUID in source (invariant #6)', () => {
    assertNoViolations('UUID en dur', scanForHardcodedUuids({ srcDir }));
  });

  it('does not import a database driver (only packages/db may)', () => {
    assertNoViolations('driver DB', scanForDbDriverImports({ srcDir }));
  });

  it('no hardcoded user-facing prose (invariant #2)', () => {
    assertNoViolations('texte utilisateur en dur', scanForUserFacingStrings({ srcDir }));
  });

  it('hosts the ONE MCP tool prefix — no copy anywhere in apps/ or packages/ (#661)', () => {
    // Repo-wide on purpose: the copies lived in five packages, and a new
    // package would bring its own architecture test only if someone thought of it.
    const repo = join(srcDir, '..', '..', '..');
    for (const root of ['apps', 'packages']) {
      assertNoViolations(
        'copie du préfixe d’outil MCP',
        scanForMcpToolPrefixCopies({
          srcDir: join(repo, root),
          skipDirs: ['tests', '__tests__'],
          skipFiles: ['packages/shared/src/mcp-tool-prefix.ts'],
        }),
      );
    }
  });

  it('hosts the ONE Nodal home folder — no hand-built `.nodalai` path in apps/, packages/ or scripts/', () => {
    // Repo-wide, like the MCP prefix above: the copies lived in a dozen
    // packages and in the repo scripts, and each one ignored NODALAI_HOME.
    // JavaScript too: the scripts are .mjs (they reach the rule through
    // scripts/lib/nodal-home.mjs).
    const repo = join(srcDir, '..', '..', '..');
    const violations = ['apps', 'packages', 'scripts'].flatMap((root) =>
      scanForNodalHomeCopies({
        srcDir: join(repo, root),
        skipDirs: ['tests', '__tests__'],
        extensions: EXECUTABLE_SOURCE_EXTENSIONS,
        // test-kit cannot depend on shared (shared's tests depend on it): the
        // profile it gives each test file holds that profile's Nodal folder,
        // said there.
        skipFiles: ['packages/shared/src/nodal-home.ts', 'packages/test-kit/src/profile-guard.ts'],
      }),
    );
    assertNoViolations('chemin ~/.nodalai recopié', violations);
  });

  it('hosts the ONE launcher of git — no git started for Nodal itself anywhere else in apps/ or packages/', () => {
    // Repo-wide, like the two rules above: a new package would bring its own
    // architecture test only if someone thought of it. The developer tools
    // are not Nodal starting git for itself: the scanners' own walker (it asks
    // git which files are source), the benchmark's commit stamp, the quality
    // portal's collector.
    const repo = join(srcDir, '..', '..', '..');
    const violations = ['apps', 'packages'].flatMap((root) =>
      scanForGitSpawnOutsideLauncher({
        srcDir: join(repo, root),
        skipDirs: ['tests', '__tests__', 'test-kit', 'bench', 'qa'],
        skipFiles: ['packages/shared/src/internal-git.ts', 'packages/shared/src/git-binary.ts'],
      }),
    );
    assertNoViolations('git lancé hors du lanceur', violations);
  });

  it('hosts the ONE address of the install’s own servers — none built from the name `localhost` in apps/, packages/ or scripts/', () => {
    // A program of the install calls its servers with the install's secret:
    // on the address they listen on (own-server.ts), never on a name. The
    // lines below are the addresses a BROWSER is given, built from the name
    // on purpose (OAuth redirect addresses registered at providers depend on
    // them): listed by line, so that a probe added beside one is still seen.
    const BROWSER_ADDRESSES: readonly { file: string; line: string }[] = [
      // The launch link `up` and `open` hand to a browser.
      {
        file: 'apps/cli/src/lib/dashboard-link.ts',
        line: 'return `http://localhost:${config.ports.web}/`;',
      },
      // The address `up` prints and logs for a person.
      {
        file: 'apps/cli/src/commands/up.ts',
        line: 'const webUrl = `http://localhost:${config.ports.web}`;',
      },
      // The dashboard's public address (better-auth's base URL, the Origin
      // and Host rules of the dashboard).
      {
        file: 'apps/cli/src/lib/env.ts',
        line: 'NEXT_PUBLIC_APP_URL: `http://localhost:${config.ports.web}`,',
      },
      // The runner's public address (the Host and Origin rules of its
      // admission). It calls itself on BIND:PORT.
      {
        file: 'apps/cli/src/lib/env.ts',
        line: 'APP_URL: `http://localhost:${config.ports.runner}`,',
      },
      // The quality portal (a tool of this repository) prints its address.
      {
        file: 'apps/qa/serve.mjs',
        line: 'console.log(`Quality portal → http://localhost:${PORT}`);',
      },
      // Bench Studio's link to a run, opened by a person.
      {
        file: 'packages/bench/src/workflows/stack.ts',
        line: 'return `http://localhost:${cfg.ports?.web ?? 3000}`;',
      },
    ];
    const repo = join(srcDir, '..', '..', '..');
    const found = ['apps', 'packages', 'scripts'].flatMap((root) =>
      scanForOwnServerByName({ srcDir: join(repo, root), skipDirs: ['tests', '__tests__'] }),
    );
    const isBrowserAddress = (v: { file: string; text: string }): boolean =>
      BROWSER_ADDRESSES.some(
        (b) => v.file.split('\\').join('/').endsWith(b.file) && v.text === b.line,
      );
    assertNoViolations(
      'adresse d’un serveur de l’installation construite sur le nom localhost',
      found.filter((v) => !isBrowserAddress(v)),
    );
    // An entry that no longer matches anything is a stale exemption: removed,
    // or the line moved and a new one would go unseen under its old name.
    const stale = BROWSER_ADDRESSES.filter(
      (b) => !found.some((v) => v.file.split('\\').join('/').endsWith(b.file) && v.text === b.line),
    );
    expect(stale).toEqual([]);
  });

  it('names the embedded database client in ONE function — nowhere else in apps/, packages/ or scripts/, tests included', () => {
    // The package's default host is `localhost`; a client of a cluster is
    // opened on the address it is served on, by one function (test-kit's
    // `clusterClient`). The CLI opens none since #1297: its sessions come from
    // packages/db (`openAdminSession`), which takes no host. Any other mention
    // of the names is refused, whatever the syntax around it. The lines below
    // are the only ones allowed, each with its reason; matched by file and
    // exact text.
    const ALLOWED: readonly { file: string; line: string; why: string }[] = [
      {
        file: 'packages/test-kit/src/real-postgres.ts',
        line: 'getPgClient(database: string, host: string): PgClientLike;',
        why: 'the type clusterClient takes the package object as: the host is required',
      },
      {
        file: 'packages/test-kit/src/real-postgres.ts',
        line: 'return cluster.getPgClient(database, PG_HOST);',
        why: 'clusterClient itself',
      },
    ];
    const repo = join(srcDir, '..', '..', '..');
    const found = ['apps', 'packages', 'scripts'].flatMap((root) =>
      scanForEmbeddedDbClientNames({
        srcDir: join(repo, root),
        skipDirs: [],
        // The scanner, whose pattern is the names, and this file, whose list
        // above quotes the allowed lines.
        skipFiles: [
          'packages/test-kit/src/architecture.ts',
          'packages/shared/src/tests/architecture.test.ts',
        ],
      }),
    );
    const isAllowed = (v: { file: string; text: string }): boolean =>
      ALLOWED.some((a) => v.file.split('\\').join('/').endsWith(a.file) && v.text === a.line);
    assertNoViolations(
      'client de la base embarquée nommé hors de la fonction qui lui donne son adresse',
      found.filter((v) => !isAllowed(v)),
    );
    // An entry that no longer matches anything is a stale exemption.
    const stale = ALLOWED.filter(
      (a) => !found.some((v) => v.file.split('\\').join('/').endsWith(a.file) && v.text === a.line),
    );
    expect(stale).toEqual([]);
  });

  it('starts nothing detached on Windows, in apps/ and packages/ (#1274)', () => {
    // A detached child on Windows has no console, and every console program it
    // starts opens a window. What must outlive its launcher goes through
    // `startOutliving`; elsewhere a child may lead its own process group only
    // with the expression that is false on Windows. Tests are not read (their
    // fixtures start stand-ins in every form).
    const ALLOWED: readonly { file: string; line: string; why: string }[] = [
      {
        file: 'apps/cli/src/lib/outliving.ts',
        line: 'detached: true,',
        why: 'startOutliving, in its branch that never runs on Windows',
      },
    ];
    const repo = join(srcDir, '..', '..', '..');
    const found = ['apps', 'packages'].flatMap((root) =>
      scanForWindowsDetachedSpawns({ srcDir: join(repo, root) }).filter(
        (v) => !/\.test\.[cm]?[jt]sx?$/.test(v.file),
      ),
    );
    const isAllowed = (v: { file: string; text: string }): boolean =>
      ALLOWED.some((a) => v.file.split('\\').join('/').endsWith(a.file) && v.text === a.line);
    assertNoViolations(
      'processus détaché sous Windows',
      found.filter((v) => !isAllowed(v)),
    );
    // An entry that no longer matches anything is a stale exemption.
    expect(
      ALLOWED.filter(
        (a) => !found.some((v) => isAllowed(v) && v.file.split('\\').join('/').endsWith(a.file)),
      ),
    ).toEqual([]);
  });

  it('hosts the ONE path identity rule — no second copy even inside this package', () => {
    assertNoViolations(
      'copie de projectKey',
      scanForProjectKeyCopies({ srcDir, skipFiles: ['project-key.ts'] }),
    );
  });
});
