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
  scanForStateFileBypass,
  scanForStateFilePathUsers,
  scanForPattern,
  scanForOwnServerByName,
  scanForGitSpawnOutsideLauncher,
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
        extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs'],
        // test-kit cannot depend on shared (shared's tests depend on it):
        // its test clusters avoid the DEFAULT install's ports, said there.
        skipFiles: ['packages/shared/src/nodal-home.ts', 'packages/test-kit/src/real-postgres.ts'],
      }),
    );
    assertNoViolations('chemin ~/.nodalai recopié', violations);
  });

  it('hosts the ONE reader and writer of the state files — in apps/, packages/ and scripts/ @cap:installer-et-demarrer/moteur', () => {
    // Repo-wide, like the two rules above: the config had two writers (CLI and
    // dashboard), both truncating it in place, and the bench wrote a third.
    //
    // WHAT IS NOT READ, as categories (each said here and in the PR):
    //   - test files (`tests/`, `__tests__/`): they build homes to test the product;
    //   - the release smokes (`scripts/smoke-*.mjs`): they write a whole, fresh
    //     config into an EMPTY home before the packed product first runs. They
    //     are the product's test harness, run in CI against the pack;
    //   - inside a file allowed to know a path (STATE_FILE_PATH_USERS below), a
    //     path copied into another variable is not followed: each of those
    //     files was read for it, and a new one makes this test red.
    const repo = join(srcDir, '..', '..', '..');
    const norm = (f: string): string => f.split('\\').join('/');
    const scan = { skipDirs: ['tests', '__tests__'] };

    // Each line that NAMES a state file, and why it may.
    const NAMED: readonly { file: string; line: string; why: string }[] = [
      {
        file: 'packages/shared/src/nodal-home.ts',
        line: "'config.json': 'NODALAI_CONFIG_PATH',",
        why: 'the one variable that moves one file of the home: a name, no path built',
      },
      {
        file: 'packages/shared/src/nodal-instances.ts',
        line: "'config.json': AbsolutePath,",
        why: 'a key of the registry of instances, not a path',
      },
      {
        file: 'packages/sandbox/src/policy.ts',
        line: "const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')) as {",
        why: "ComfyUI's own config.json, in ComfyUI's folder: not a Nodal file",
      },
      {
        file: 'packages/test-kit/src/real-postgres.ts',
        line: "configPath: string = join(homedir(), '.nodalai', 'config.json'),",
        why: 'test helper, read only: the ports a real-Postgres test must avoid (test-kit cannot depend on shared)',
      },
      // Developer scripts under PLAIN Node (`.mjs`): they cannot load
      // nodal-config-file.ts, whose imports carry no extension. Readers only;
      // `configHoteDepuis` (scripts/lib/live-stack.mjs) tells an absent file
      // from an unusable one and stops on the second.
      {
        file: 'scripts/bench-studio.mjs',
        line: "const HOST_CONFIG = nodalHomeEntry('config.json');",
        why: 'reads the ports of the stack it must not take',
      },
      {
        file: 'scripts/boot-stack.mjs',
        line: "const { workerSecret } = JSON.parse(readFileSync(nodalHomeEntry('config.json'), 'utf8'));",
        why: 'reads the secret to call the stack it booted',
      },
      {
        file: 'scripts/release-check.mjs',
        line: "const FICHIER_LU = nodalHomeEntry('config.json');",
        why: 'reads the ports of a stack that a build would kill',
      },
    ];
    // Each file that may KNOW a state file's path: it reads and writes the file
    // only through the module (or names the path in a message).
    const STATE_FILE_PATH_USERS: readonly string[] = [
      'apps/cli/src/commands/init.ts',
      'apps/cli/src/commands/mcp.ts',
      'apps/cli/src/commands/open.ts',
      'apps/cli/src/commands/up.ts',
      'apps/cli/src/lib/already-running.ts',
      'apps/cli/src/lib/config.ts',
      'apps/cli/src/lib/processes.ts',
      'apps/runner/src/measure/job-announcement-cli.ts',
      'apps/runner/src/measure/spoken-reasoning-cli.ts',
      'apps/web/src/lib/actions.ts',
      'apps/web/src/lib/cli-config.ts',
      'packages/bench/src/campaign/instance.ts',
      'packages/bench/src/sections/delegation.ts',
      'packages/bench/src/workflows/stack.ts',
      'packages/db/src/queries/master-key-guard.ts',
      'packages/secrets/src/index.ts',
      // The one variable that moves config.json (a name, no path built).
      'packages/shared/src/nodal-home.ts',
    ];

    const skipFiles = [
      'packages/shared/src/state-files.ts',
      'packages/test-kit/src/architecture.ts',
    ];
    const isSmoke = (f: string): boolean => /\/scripts\/smoke-[^/]+\.mjs$/.test(norm(f));
    const found = ['apps', 'packages', 'scripts']
      .flatMap((root) => scanForStateFileBypass({ ...scan, srcDir: join(repo, root), skipFiles }))
      .filter((v) => !isSmoke(v.file));
    const allowed = (v: { file: string; text: string; rule: string }): boolean =>
      v.rule === 'state-file-name' &&
      NAMED.some((n) => norm(v.file).endsWith(n.file) && v.text === n.line.slice(0, 120));
    assertNoViolations(
      'fichier d’état nommé ou écrit hors de state-files.ts',
      found.filter((v) => !allowed(v)),
    );
    expect(
      NAMED.filter(
        (n) => !found.some((v) => norm(v.file).endsWith(n.file) && v.text === n.line.slice(0, 120)),
      ),
      'an allowed line that no longer exists: remove it, or it would cover a new one',
    ).toEqual([]);

    const users = ['apps', 'packages', 'scripts']
      .flatMap((root) =>
        scanForStateFilePathUsers({ ...scan, srcDir: join(repo, root), skipFiles }),
      )
      .map((v) => norm(v.file));
    expect(
      users.filter((f) => !STATE_FILE_PATH_USERS.some((u) => f.endsWith(u))),
      'a file that knows a state file’s path: it must read and write it through state-files.ts; once read for that, list it',
    ).toEqual([]);
    expect(
      STATE_FILE_PATH_USERS.filter((u) => !users.some((f) => f.endsWith(u))),
      'a listed file that no longer knows the path: remove it from the list',
    ).toEqual([]);
  });

  it('changes config.json through ONE function, which hands its writer the config as it is at the write @cap:installer-et-demarrer/moteur', async () => {
    // The module offers one way to change an existing config, and one to
    // create a new one. A function that replaced the whole file with a copy
    // (the `writeNodalConfigFile` this PR first had, `writeConfig` in the CLI)
    // is how a copy read before a minute of questions erased what changed
    // meanwhile.
    const mod = await import('../nodal-config-file');
    expect(Object.keys(mod).sort()).toEqual([
      'NODAL_CONFIG_FILE',
      'createNodalConfigFile',
      'readNodalConfigFile',
      'serializeNodalConfig',
      'updateNodalConfigFile',
    ]);
    const repo = join(srcDir, '..', '..', '..');
    const scan = (pattern: RegExp, rule: string) =>
      ['apps', 'packages', 'scripts'].flatMap((root) =>
        scanForPattern(
          {
            srcDir: join(repo, root),
            skipDirs: ['tests', '__tests__'],
            skipFiles: ['packages/shared/src/nodal-config-file.ts'],
            extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs'],
          },
          { pattern, rule },
        ),
      );
    // Nobody else hands the config's spec or its bytes to the state-file writer.
    assertNoViolations(
      'config.json écrit hors de nodal-config-file.ts',
      scan(/\bNODAL_CONFIG_FILE\b|\bserializeNodalConfig\(/, 'config-written-elsewhere'),
    );
    // A change that ignores the config it is given writes back a copy from
    // earlier: `update…(() => saved)`. Its form is refused wherever it is
    // called (the CLI's `updateConfig`, the dashboard's `updateNodalaiConfig`).
    assertNoViolations(
      'changement de config.json qui ignore la config à jour',
      scan(
        /\bupdate(?:Config|NodalaiConfig|NodalConfigFile)\(\s*(?:[\w.]+,\s*)?\(\s*(?:_\w*)?\s*\)\s*=>/,
        'config-change-ignores-current',
      ),
    );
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
        line: 'return `http://localhost:${readNodalConfigFile(nodalConfigPath())?.ports.web ?? 3000}`;',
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

  it('hosts the ONE path identity rule — no second copy even inside this package', () => {
    assertNoViolations(
      'copie de projectKey',
      scanForProjectKeyCopies({ srcDir, skipFiles: ['project-key.ts'] }),
    );
  });
});
