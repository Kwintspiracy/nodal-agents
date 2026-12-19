// @nodal-agents/shared — architecture invariant tests.
//
// This package had NO architecture test. That gap is how a personal agent slug
// reached shipped source: the guard existed in 15 packages and this was not one
// of them, so nothing looked at it. Wiring it up is the point of
// @nodal-agents/test-kit — one scanner, every package, no local copies to drift.

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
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
  scanForEmbeddedDbClientNames,
  scanForGitSpawnOutsideLauncher,
  listSourceFiles,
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
        // test-kit cannot depend on shared (shared's tests depend on it):
        // its test clusters avoid the DEFAULT install's ports, said there.
        skipFiles: ['packages/shared/src/nodal-home.ts', 'packages/test-kit/src/real-postgres.ts'],
      }),
    );
    assertNoViolations('chemin ~/.nodalai recopié', violations);
  });

  it('makes a first-level folder of the Nodal home by ONE path, nodalHomeFolder: no other code builds the path of one (#1295) @cap:installer-et-demarrer/moteur', () => {
    // Every folder Nodal makes in its folder is a name of its registry
    // (NODAL_HOME_FOLDERS), and `nodalHomeFolder` creates it with its own list.
    // Three ways to make one without it, each refused here, repo-wide:
    //   - `home-folder-entry`: `nodalHomeEntry` given anything but
    //     'config.json' (it gives the path of a folder, creating nothing);
    //   - `home-folder-path`: `nodalHomeFolderPath` (the path alone) outside the
    //     files listed below, each with its reason;
    //   - `home-folder-join`: a name without a dot joined straight onto the
    //     home (`join(nodalHome(…), 'x'`, `join(CONFIG_DIR, 'x'`): a folder.
    //     A name with a dot is a file, which the folder's list covers.
    // WHAT IS NOT SEEN: a path built from a variable that holds the home under
    // another name (the bench's campaign homes, `instance.home`), or a name
    // assembled at run time. The scan reads text.
    const repo = join(srcDir, '..', '..', '..');
    const norm = (f: string): string => f.split('\\').join('/');
    const PATH_USERS: readonly { file: string; why: string }[] = [
      { file: 'packages/shared/src/nodal-home.ts', why: 'defines it' },
      { file: 'packages/shared/src/nodal-instances.ts', why: 'nodalHomeFolder itself' },
      {
        file: 'packages/shared/src/state-files.ts',
        why: 'the path of pids/processes.json; the CLI creates pids at start',
      },
      {
        file: 'apps/cli/src/lib/config.ts',
        why: 'names its three folders; ensureConfigDir creates them by the common path',
      },
      { file: 'apps/web/src/lib/service-logs.ts', why: 'reads the logs; the CLI creates them' },
      {
        file: 'packages/page-render/src/install.ts',
        why: 'reads the state of the renderer; its writers go through nodalHomeFolder',
      },
      {
        file: 'packages/bench/src/campaign/instance.ts',
        why: "the path of ANOTHER instance's folder, created by that instance",
      },
    ];
    const scan = (pattern: RegExp, rule: string, skipFiles: string[] = []) =>
      ['apps', 'packages', 'scripts'].flatMap((root) =>
        scanForPattern(
          {
            srcDir: join(repo, root),
            skipDirs: ['tests', '__tests__'],
            skipFiles,
            extensions: EXECUTABLE_SOURCE_EXTENSIONS,
          },
          { pattern, rule },
        ),
      );
    assertNoViolations('dossier du dossier de Nodal nommé hors de son registre', [
      ...scan(/\bnodalHomeEntry\(\s*(?!['"]config\.json['"])/, 'home-folder-entry', [
        'packages/shared/src/nodal-home.ts',
        'packages/shared/src/nodal-instances.ts',
      ]),
      ...scan(
        /\bjoin\(\s*(?:nodalHome\([^)]*\)|CONFIG_DIR)\s*,\s*(['"`])[^'"`.]+\1/,
        'home-folder-join',
      ),
    ]);
    const users = [
      ...new Set(scan(/\bnodalHomeFolderPath\(/, 'home-folder-path').map((v) => norm(v.file))),
    ];
    expect(
      users.filter((f) => !PATH_USERS.some((u) => f.endsWith(u.file))),
      'a file that builds the path of a folder of the Nodal home: create it with nodalHomeFolder, or list it with its reason',
    ).toEqual([]);
    expect(
      PATH_USERS.filter((u) => !users.some((f) => f.endsWith(u.file))),
      'a listed file that no longer builds such a path: remove it from the list',
    ).toEqual([]);
  });

  it('outside state-files.ts, a source line that names a state file is a listed one (three developer scripts read config.json), and so is a file that knows their path: a scan of the text, not of what runs @cap:installer-et-demarrer/moteur', () => {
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
    //     files was read for it, and a new one makes this test red;
    //   - a name built at run time (`'config' + '.json'`), or a path reached
    //     through a TypeScript path alias, is not seen: the scan reads text.
    // So it keeps the ordinary ways of reaching a state file in one place; it
    // does not prove that no other code can.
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
    // A change that ignores the config it is given: see the describe at the end
    // of this file, which reads the code rather than the shape of a parenthesis.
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

  it('names the embedded database client in ONE function per program — nowhere else in apps/, packages/ or scripts/, tests included', () => {
    // The package's default host is `localhost`; every client of the
    // install's database is opened on the address it is served on, by one
    // function (`installDbClient`, and test-kit's `clusterClient`). Any other
    // mention of the names is refused, whatever the syntax around it. The
    // lines below are the only ones allowed, each with its reason; matched by
    // file and exact text.
    const ALLOWED: readonly { file: string; line: string; why: string }[] = [
      {
        file: 'apps/cli/src/lib/postgres.ts',
        line: 'getPgClient(database: string, host: string): C;',
        why: 'the type installDbClient takes the package object as: the host is required',
      },
      {
        file: 'apps/cli/src/lib/postgres.ts',
        line: 'return pg.getPgClient(database, INSTALL_PORT_ADDRESSES.postgres.served);',
        why: 'installDbClient itself',
      },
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
      {
        file: 'apps/cli/src/tests/detach-start-fails-loud.test.ts',
        line: 'getPgClient() {',
        why: 'a fake of the package class: startEmbeddedPostgres opens it through installDbClient; it connects nowhere',
      },
      {
        file: 'apps/cli/src/tests/postgres-auth-failure.test.ts',
        line: 'return { getPgClient: () => ({ connect, end: async () => {} }) };',
        why: 'a fake of the package object: startAndWaitUntilReady opens it through installDbClient; it connects nowhere',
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

  it('hosts the ONE path identity rule — no second copy even inside this package', () => {
    assertNoViolations(
      'copie de projectKey',
      scanForProjectKeyCopies({ srcDir, skipFiles: ['project-key.ts'] }),
    );
  });
});

// ─── A change of config.json that ignores the config it is given ────────────
//
// `updateConfig`, `updateNodalaiConfig` and `updateNodalConfigFile` hand their
// change the config AS IT IS at the write. A change that does not read it
// writes back a copy from earlier: `update…((current) => saved)` erased what
// another program changed meanwhile, whatever its parameter is called.
//
// WHAT THE CHECK SEES (TypeScript's parser, not a run): a DIRECT call whose
// callee is one of these three names. A change written inline there must
// mention its parameter somewhere in its body; a change passed by name is
// allowed only in the two functions that forward their own caller's change,
// listed below. WHAT IT DOES NOT SEE, each pinned by a test below: a call
// through an alias (`const c = updateConfig; c(...)`) or through a member
// (`shared.updateNodalConfigFile(...)`); and a mention that does not use the
// value (`void current; return saved`). An optional call (`updateConfig?.(...)`)
// is a direct call to the parser, and is seen.
// It catches the ordinary form of the mistake; it is not a proof.

/** Each changer, and the position of its change among its arguments. */
const CONFIG_CHANGERS = new Map([
  ['updateConfig', 0],
  ['updateNodalaiConfig', 0],
  ['updateNodalConfigFile', 1],
]);

/** The functions that hand on their caller's change as it is, and why. */
const CHANGE_FORWARDERS: readonly { file: string; why: string }[] = [
  { file: 'apps/cli/src/lib/config.ts', why: "the CLI's updateConfig: its own caller's change" },
  { file: 'apps/web/src/lib/cli-config.ts', why: "the dashboard's updateNodalaiConfig: same" },
];

/** The names a parameter binds: `current`, or every name a pattern unpacks. */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : boundNames(e.name)));
}

/** True when `body` reads one of `names` (a declaration of the name is not a read). */
function reads(body: ts.Node, names: readonly string[]): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && names.includes(n.text)) {
      const p = n.parent;
      const declares =
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isBindingElement(p) && p.propertyName === n);
      if (!declares) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return found;
}

/** Each call of a config changer in `source` whose change ignores its parameter. */
function changesIgnoringCurrent(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      CONFIG_CHANGERS.has(n.expression.text)
    ) {
      const change = n.arguments[CONFIG_CHANGERS.get(n.expression.text)!];
      const at = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
      if (change && (ts.isArrowFunction(change) || ts.isFunctionExpression(change))) {
        const first = change.parameters[0];
        if (!first || !reads(change.body, boundNames(first.name))) {
          out.push(`${at}: the change does not read the config it is given`);
        }
      } else if (!CHANGE_FORWARDERS.some((f) => file.endsWith(f.file))) {
        out.push(`${at}: a change passed by name, outside the two forwarders`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('a direct call of a config changer mentions the config it is given @cap:installer-et-demarrer/moteur', () => {
  it('a change written inline that never mentions its parameter is refused, whatever the parameter is called', () => {
    for (const src of [
      'await updateConfig(() => saved);',
      'await updateConfig((current) => saved);',
      'await updateNodalaiConfig((c) => ({ ...saved, ports: c0 }));',
      'await updateNodalConfigFile(path, function (cfg) { return saved; });',
      'await updateConfig(({ ports }) => saved);',
      'await updateConfig((current) => saved, configFile);',
      // An optional call is a direct call.
      'updateConfig?.((_current) => saved);',
    ]) {
      expect(changesIgnoringCurrent('x.ts', src), src).toHaveLength(1);
    }
  });

  it('a change that mentions its parameter passes, in every form it is written', () => {
    for (const src of [
      'await updateConfig((current) => ({ ...current, ports }));',
      'await updateConfig((c) => { const n = { ...c }; return n; });',
      'await updateNodalConfigFile(path, (cfg) => ({ ...cfg, a: 1 }));',
      'await updateConfig((c) => ({ ...c, a: 1 }), configFile);',
      'await updateConfig(({ ports, ...rest }) => ({ ...rest, ports: { ...ports, web: 1 } }));',
    ]) {
      expect(changesIgnoringCurrent('x.ts', src), src).toEqual([]);
    }
  });

  it('what the check does not see, said as it is: an alias, a member call, a mention that uses nothing', () => {
    for (const src of [
      'const changeConfig = updateConfig; changeConfig((_current) => saved);',
      'shared.updateNodalConfigFile(path, (_current) => saved);',
      'updateConfig((current) => { void current; return saved; });',
    ]) {
      expect(changesIgnoringCurrent('x.ts', src), src).toEqual([]);
    }
  });

  it('a change passed by name is refused outside the two forwarders', () => {
    expect(
      changesIgnoringCurrent('apps/cli/src/commands/up.ts', 'updateConfig(keepSaved);'),
    ).toHaveLength(1);
    expect(
      changesIgnoringCurrent(
        'apps/cli/src/lib/config.ts',
        'return updateNodalConfigFile(configFile, change);',
      ),
    ).toEqual([]);
  });

  it('no direct call in apps/, packages/ or scripts/ passes a change that never mentions the config it is given', () => {
    const repo = join(srcDir, '..', '..', '..');
    const norm = (f: string): string => f.split('\\').join('/');
    const found: string[] = [];
    let calls = 0;
    for (const root of ['apps', 'packages', 'scripts']) {
      for (const f of listSourceFiles(join(repo, root), {
        skipDirs: ['tests', '__tests__'],
        extensions: ['.ts', '.tsx', '.mjs'],
      })) {
        const text = readFileSync(f, 'utf8');
        if (![...CONFIG_CHANGERS.keys()].some((n) => text.includes(`${n}(`))) continue;
        calls++;
        found.push(...changesIgnoringCurrent(norm(f).slice(norm(repo).length + 1), text));
      }
    }
    expect(found).toEqual([]);
    // Each listed forwarder still hands on a change by name: a stale entry
    // would cover a new one.
    for (const f of CHANGE_FORWARDERS) {
      const own = changesIgnoringCurrent(
        'not-a-forwarder.ts',
        readFileSync(join(repo, f.file), 'utf8'),
      );
      expect(own, `${f.file} no longer forwards a change: remove it from the list`).toHaveLength(1);
    }
    // The scan reads the files that call a changer: if it read none, it proves nothing.
    expect(calls).toBeGreaterThanOrEqual(4);
  });
});

// ── The permission gate (#1217) ──────────────────────────────────────────────
//
// Two CI Windows jobs run the test files that set permissions for real in a
// setting the full suite never meets (PowerShell's constrained language mode;
// an ordinary account, not the runner's elevated Administrator). They read the
// ONE list of those files in scripts/permission-gate.mjs. A file that sets
// permissions for real and is not listed would never be run there: this scan
// reads every test file of the repository for a call that reaches the writer
// (the opening of the Nodal folder, a secret write, icacls.exe asked to change
// a list) and fails on one that is neither in the gate nor named, with its
// reason, as not in it.
//
// WHAT IT SEES: the text of a test file. A call made through a helper of
// another name, defined in a file that is not a test, is not seen.

const REPO_ROOT = join(srcDir, '..', '..', '..');

/** A call that sets permissions for real when it runs on Windows. */
const SETS_PERMISSIONS =
  /\b(?:makeFolderPrivate|makeFoldersPrivate|openNodalHome|makeNodalHomePrivate|nodalHomeFolder|protectNewSecretFile|createMasterKeyFile|createNodalConfigFile|updateNodalConfigFile|ensureConfigDir|createConfig|updateConfig|getMasterKey)\s*\(|carriesSecret:\s*true|icacls[\s\S]{0,200}?\/(?:grant|inheritance|reset|deny|setowner|remove)\b/;

const TEST_FILE = /\.test\.(?:ts|tsx|mts|mjs|js)$/;

/** The test files under `dir`: git's view of the source (`listSourceFiles`), never a list of build folders of its own. */
function testFilesUnder(dir: string): string[] {
  return listSourceFiles(dir, { extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js'] }).filter((f) =>
    TEST_FILE.test(f),
  );
}

interface PermissionGateModule {
  readonly PERMISSION_GATE: readonly { dir: string; files: readonly string[] }[];
  readonly SECOND_ACCOUNT_GATE: { dir: string; writer: string; reader: string };
  readonly NOT_IN_THE_GATE: Readonly<Record<string, string>>;
}

async function permissionGate(): Promise<{
  listed: Set<string>;
  reader: string;
  notInIt: Readonly<Record<string, string>>;
}> {
  const gate = (await import(
    pathToFileURL(join(REPO_ROOT, 'scripts', 'permission-gate.mjs')).href
  )) as PermissionGateModule;
  const listed = new Set<string>();
  for (const { dir, files } of gate.PERMISSION_GATE) {
    for (const f of files) listed.add(`${dir}/${f}`);
  }
  const second = gate.SECOND_ACCOUNT_GATE;
  listed.add(`${second.dir}/${second.writer}`);
  return { listed, reader: `${second.dir}/${second.reader}`, notInIt: gate.NOT_IN_THE_GATE };
}

describe('every test file that sets permissions for real is in the permission gate @cap:installer-et-demarrer/moteur', () => {
  it('scripts/permission-gate.mjs lists each of them, or names it as not in it with its reason', async () => {
    const { listed, reader, notInIt } = await permissionGate();
    const relative = (p: string): string =>
      p
        .slice(REPO_ROOT.length + 1)
        .split(sep)
        .join('/');
    const found = ['apps', 'packages', 'scripts']
      .flatMap((d) => testFilesUnder(join(REPO_ROOT, d)))
      .filter((p) => SETS_PERMISSIONS.test(readFileSync(p, 'utf-8')))
      .map(relative)
      .sort();
    const unlisted = found.filter((f) => !listed.has(f) && f !== reader && !(f in notInIt));
    expect(unlisted, 'set permissions for real but are not in scripts/permission-gate.mjs').toEqual(
      [],
    );
    // Each entry names a file that exists and that the scan finds: a stale
    // entry would make a job red with "not in the report", or hide a removal.
    // The second account's reader sets nothing: it only has to exist.
    expect(existsSync(join(REPO_ROOT, reader)), reader).toBe(true);
    const stale = [...listed, ...Object.keys(notInIt)].filter(
      (f) => !existsSync(join(REPO_ROOT, f)) || !found.includes(f),
    );
    expect(stale, 'named in scripts/permission-gate.mjs but not found setting permissions').toEqual(
      [],
    );
    // The scan reads the files of the repository: if it found few, it proves nothing.
    expect(found.length).toBeGreaterThanOrEqual(10);
  });

  it('the scan sees each form a call that sets permissions takes', () => {
    for (const text of [
      'openNodalHome({ NODALAI_HOME: dir }, user);',
      'makeFolderPrivate (dir)',
      "const SPEC = { carriesSecret: true, kind: 'keeps-last-good' };",
      "execFileSync('icacls.exe', [dir, '/inheritance:r']);",
      "run(icacls, [\n  folder,\n  '/grant:r', `*${sid}:F`,\n]);",
      'await cfg.updateConfig((c) => c);',
    ]) {
      expect(SETS_PERMISSIONS.test(text), text).toBe(true);
    }
    for (const text of [
      'assertPrivateFolder(dir)',
      'carriesSecret: false',
      'const openNodalHomeLater = 1;',
      "execFileSync('icacls.exe', [dir]);",
    ]) {
      expect(SETS_PERMISSIONS.test(text), text).toBe(false);
    }
  });
});
