// architecture.ts — one implementation of the invariant scanners, instead of 15.
//
// The invariants ARE enforced today — that is the correction to audit finding
// CODE-001, which claimed the opposite because it looked for ESLint rules and
// never for tests. But they are enforced by 15 near-identical
// `architecture.test.ts` files, each carrying its own copy of the slug list, the
// forbidden-string patterns and the directory walker.
//
// Fifteen copies means fifteen places to update when an agent is renamed, and
// fifteen chances for one to drift into being weaker than the others — a guard
// that is right in fourteen packages and wrong in the fifteenth is worse than a
// single guard, because nobody re-reads the passing ones.
//
// So the scanners live here and each package's suite becomes a call.

import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { sourceFilesUnder } from './source-files';

export interface Violation {
  file: string;
  line: number;
  text: string;
  /** Which rule fired. */
  rule: string;
}

export interface ScanOptions {
  /** Directory to walk. Usually the package's `src/`. */
  srcDir: string;
  /**
   * Directory names to skip, among the SOURCE files (git's view: build output,
   * caches and dependencies are never read, whatever this list says).
   *
   * `tests` is skipped by default and that is deliberate, not laxity: a test
   * legitimately names an agent in a fixture. The cost is that a violation
   * introduced inside a test file is invisible — accepted, because the
   * alternative (annotating every fixture) makes the guard hated and disabled.
   */
  skipDirs?: readonly string[];
  /**
   * Absolute paths to exclude, matched by suffix.
   *
   * For the file that DEFINES a denylist: this module lists every forbidden
   * slug as a string literal, so scanning it reports eleven violations that are
   * the rule itself. Left in, that constant floor hides the twelfth — a real
   * one — behind noise nobody reads twice.
   */
  skipFiles?: readonly string[];
  /**
   * File extensions to read (default `.ts`, `.tsx`). A rule that must also
   * see plain JavaScript — scripts, `.mjs` portals — widens it. Honoured by
   * `scanForPattern`.
   */
  extensions?: readonly string[];
}

/** Normalised suffix match, so a caller can pass a posix or win32 path. */
function isSkipped(file: string, skipFiles: readonly string[]): boolean {
  const norm = file.split('\\').join('/');
  return skipFiles.some((s) => norm.endsWith(s.split('\\').join('/')));
}

const TS_EXTENSIONS = ['.ts', '.tsx'] as const;

/**
 * Every kind of source file the repository can execute: TypeScript and
 * JavaScript, in each module flavour. ONE list, for every scanner whose rule
 * must also see plain JavaScript (scripts, `.mjs` portals): a list per scanner
 * is how one of them came to read five kinds while another read seven.
 */
export const EXECUTABLE_SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
] as const;

/**
 * The source files under `dir` (git's view: tracked, or new and not ignored,
 * `sourceFilesUnder`) with one of the extensions, outside the directories the
 * scanner chooses not to read (`skip`: tests, never a build output, which git
 * already leaves out).
 */
function collectTsFiles(
  dir: string,
  skip: readonly string[],
  acc: string[] = [],
  extensions: readonly string[] = TS_EXTENSIONS,
): string[] {
  const base = resolve(dir);
  for (const file of sourceFilesUnder(base)) {
    if (!extensions.some((x) => file.endsWith(x))) continue;
    const dirs = relative(base, file).split(/[\\/]/).slice(0, -1);
    if (dirs.some((d) => skip.includes(d))) continue;
    acc.push(file);
  }
  return acc;
}

/** What a scanner does not read by default: tests (see `ScanOptions.skipDirs`). */
const DEFAULT_SKIP = ['tests', '__tests__'] as const;

/**
 * The source files under `dir` that a scanner reads: git's view of what is
 * source (`sourceFilesUnder`), with one of `extensions`, outside the
 * directories named in `skipDirs` (default: none). For a test that walks the
 * tree itself: it walks THIS, and never keeps a list of build folders.
 */
export function listSourceFiles(
  dir: string,
  opts: { skipDirs?: readonly string[]; extensions?: readonly string[] } = {},
): string[] {
  return collectTsFiles(dir, opts.skipDirs ?? [], [], opts.extensions ?? TS_EXTENSIONS);
}

/**
 * Agent and server slugs that must never appear in shipped source.
 *
 * Invariant #1: skills, routing, team blocks and sub-agent descriptions come
 * 100 % from the DB. A slug in source means a behaviour keyed to ONE user's
 * setup, which is the thing the invariant exists to prevent.
 *
 * Kept as one list here so renaming an agent is one edit, not fifteen.
 */
export const FORBIDDEN_AGENT_SLUGS: readonly string[] = [
  'ender',
  'pavel',
  'boris',
  'jennie',
  'stanley',
  'sherlock',
  // `cortex` is deliberately ABSENT. The product ships a public catalog
  // connector called `cogni-cortex` (packages/shared/src/mcp-catalog.ts), so
  // the bare word cannot tell product data from a personal agent name — it
  // fired on the catalog entry, its label and its description. A rule that
  // flags the product's own connector gets disabled, not fixed. The personal
  // agent names below still cover the risk the invariant is about.
  'tatooine',
  'sputnik',
  'displacer',
  'alfred',
  // The owner's own handle. Present in all 12 adapter copies and absent from
  // this list until the adapters were folded in — propagating without it would
  // have made the shared guard weaker than the copies it replaced.
  'kwint',
] as const;

/**
 * Strings that would put words in an agent's mouth.
 *
 * Invariant #2: the LLM speaks or the runner stays silent. Platform UI
 * describing what an ACTION does is exempt — that is why the list is specific
 * phrases rather than "any French or English sentence".
 */
export const FORBIDDEN_USER_FACING: readonly RegExp[] = [
  /\bSorry\b/,
  /\bDésolé\b/,
  /\bVoici votre résultat\b/,
  /\bJe ne peux pas\b/,
  /\bI can'?t help with\b/,
] as const;

/** Invariant #1 — no hardcoded agent slug in shipped source. */
export function scanForAgentSlugs(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP).filter(
    (f) => !isSkipped(f, opts.skipFiles ?? []),
  );
  const out: Violation[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, i) => {
      const lower = line.toLowerCase();
      for (const slug of FORBIDDEN_AGENT_SLUGS) {
        // Word-boundary match: `cortex` must not fire on `cortexAnalyser`, but
        // must fire on `cogni-cortex`.
        if (new RegExp(`\\b${slug}\\b`).test(lower)) {
          out.push({ file, line: i + 1, text: line.trim().slice(0, 120), rule: `slug:${slug}` });
        }
      }
    });
  }
  return out;
}

/** Invariant #2 — no hardcoded user-facing prose in shipped source. */
export function scanForUserFacingStrings(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP).filter(
    (f) => !isSkipped(f, opts.skipFiles ?? []),
  );
  const out: Violation[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, i) => {
      for (const re of FORBIDDEN_USER_FACING) {
        if (re.test(line)) {
          out.push({ file, line: i + 1, text: line.trim().slice(0, 120), rule: String(re) });
        }
      }
    });
  }
  return out;
}

/** Invariant: only packages/db may import a database driver. */
export function scanForDbDriverImports(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP).filter(
    (f) => !isSkipped(f, opts.skipFiles ?? []),
  );
  const out: Violation[] = [];
  const re = /from\s+['"](pg|postgres|drizzle-orm(\/.*)?)['"]/;
  for (const file of files) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, i) => {
      if (re.test(line)) {
        out.push({ file, line: i + 1, text: line.trim().slice(0, 120), rule: 'db-driver-import' });
      }
    });
  }
  return out;
}

/**
 * Invariant #6 — no per-user values in shipped source.
 *
 * A UUID literal is an id from ONE install's database. Shipped, it makes the
 * code behave correctly for its author and silently wrong for everyone else.
 */
export function scanForHardcodedUuids(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    // Quoted, so a UUID inside a comment or a doc example does not fire.
    pattern: /['"`][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"`]/i,
    rule: 'hardcoded-uuid',
    allowMatch: isSeedUuid,
  });
}

/**
 * A zero-prefixed UUID is a SEEDED default, identical in every install
 * (`00000000-0000-0000-0000-000000000002` is the default entity everywhere).
 *
 * The invariant forbids per-USER values; a constant the installer writes on
 * first boot is the opposite of that, and flagging it would push people to
 * disable the check rather than fix anything.
 */
export function isSeedUuid(match: string): boolean {
  return /^['"`]0{8}-0{4}-0{4}-0{4}-[0-9a-f]{12}['"`]$/i.test(match);
}

/**
 * Layering — an adapter must not reach into db / llm / auth / memory.
 *
 * dependency-cruiser enforces this at the graph level; this catches it at the
 * package's own suite, where the failure names the line rather than an edge.
 */
export function scanForForbiddenPackageImports(
  opts: ScanOptions,
  packages: readonly string[],
): Violation[] {
  const escaped = packages.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return scanForPattern(opts, {
    pattern: new RegExp(`from\\s+['"](${escaped})(/[^'"]*)?['"]`),
    rule: 'forbidden-import',
  });
}

/**
 * The packages whose factories build a model provider client. When a base URL
 * or a key is not passed, these factories read one from the process
 * environment, so the destination of a key would be decided by whatever the
 * shell that started Nodal exports. `@ai-sdk/provider` and
 * `@ai-sdk/provider-utils` are type and helper packages, not clients.
 */
const PROVIDER_SDK_SPECIFIER = String.raw`['"](@ai-sdk\/(?!provider(?:-utils)?['"/])[^'"/]+|@openrouter\/ai-sdk-provider|ollama-ai-provider[^'"/]*|@anthropic-ai\/sdk|openai|@google\/genai|@google\/generative-ai|@mistralai\/[^'"/]+|groq-sdk)(?:\/[^'"]*)?['"]`;

export const MODEL_PROVIDER_SDK_IMPORT = new RegExp(
  String.raw`(?:from\s+|import\s*\(\s*)` + PROVIDER_SDK_SPECIFIER,
);

/**
 * Invariant: a model provider client is built in ONE package (`@nodal-agents/llm`).
 * Run over any other package's source: every import of a provider SDK is a
 * violation, because a client built there would not go through the endpoint
 * resolution (`resolveProviderEndpoint`) that decides where a key is sent.
 */
export function scanForModelProviderSdkImports(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    pattern: MODEL_PROVIDER_SDK_IMPORT,
    rule: 'model-provider-sdk-import',
  });
}

/**
 * Invariant: inside the package that builds model clients, every factory call
 * of a provider SDK is matched by a `resolveProviderEndpoint(` call in the same
 * file, so each client receives the stored (or official) address and the
 * stored key explicitly, never an environment default.
 *
 * The factories are found from the file's own imports of a provider SDK, not
 * from a list of names: a new SDK, or a new factory of a known one, is counted
 * the day it is imported.
 */
export function scanForModelClientsWithoutEndpoint(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(
    opts.srcDir,
    opts.skipDirs ?? DEFAULT_SKIP,
    [],
    opts.extensions ?? TS_EXTENSIONS,
  ).filter((f) => !isSkipped(f, opts.skipFiles ?? []));
  const importRe = new RegExp(
    String.raw`import\s*(type\s+)?\{([^}]*)\}\s*from\s*` + PROVIDER_SDK_SPECIFIER,
    'g',
  );
  const out: Violation[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf-8');
    const factories: string[] = [];
    for (const m of text.matchAll(importRe)) {
      if (m[1]) continue; // `import type { … }`: no factory
      for (const part of (m[2] ?? '').split(',')) {
        const spec = part.trim();
        if (spec.length === 0 || spec.startsWith('type ')) continue;
        const local = spec
          .split(/\s+as\s+/)
          .pop()
          ?.trim();
        if (local && /^create[A-Z]/.test(local)) factories.push(local);
      }
    }
    if (factories.length === 0) continue;
    const lines = text.split('\n');
    const isCode = (line: string): boolean => !/^\s*(\/\/|\*|\/\*)/.test(line);
    const resolverCalls = lines.filter(
      (l) => isCode(l) && /\bresolveProviderEndpoint\s*\(/.test(l),
    ).length;
    const factoryLines: Array<{ line: number; text: string }> = [];
    lines.forEach((l, i) => {
      if (!isCode(l) || /^\s*import\b/.test(l)) return;
      if (factories.some((f) => new RegExp(String.raw`\b${f}\s*\(`).test(l))) {
        factoryLines.push({ line: i + 1, text: l.trim().slice(0, 120) });
      }
    });
    if (factoryLines.length > resolverCalls) {
      for (const f of factoryLines) {
        out.push({ file, line: f.line, text: f.text, rule: 'model-client-without-endpoint' });
      }
    }
  }
  return out;
}

/**
 * Generic line scanner, so a package-specific rule reuses the shared walker
 * instead of shipping its twelfth copy of a recursive readdir.
 */
export function scanForPattern(
  opts: ScanOptions,
  spec: {
    pattern: RegExp;
    rule: string;
    /**
     * Called with each MATCH, not each line. Match-level on purpose: a
     * line-level filter would let a real value hide on the same line as an
     * allowed placeholder (`'me@example.com', 'quentin@gmail.com'`).
     */
    allowMatch?: (match: string) => boolean;
  },
): Violation[] {
  const files = collectTsFiles(
    opts.srcDir,
    opts.skipDirs ?? DEFAULT_SKIP,
    [],
    opts.extensions ?? TS_EXTENSIONS,
  ).filter((f) => !isSkipped(f, opts.skipFiles ?? []));
  const flags = spec.pattern.flags.includes('g') ? spec.pattern.flags : `${spec.pattern.flags}g`;
  const out: Violation[] = [];
  for (const file of files) {
    readFileSync(file, 'utf-8')
      .split('\n')
      .forEach((line, i) => {
        for (const m of line.matchAll(new RegExp(spec.pattern.source, flags))) {
          if (spec.allowMatch?.(m[0])) continue;
          out.push({ file, line: i + 1, text: line.trim().slice(0, 120), rule: spec.rule });
          break;
        }
      });
  }
  return out;
}

/**
 * La règle d'identité d'un chemin (« lettre de lecteur ⇒ casse repliée ») ne
 * vit qu'à UN endroit : `packages/shared/src/project-key.ts`.
 *
 * Elle a existé en trois copies jusqu'au 03/09 (runner, web, outil de code),
 * et un désaccord entre elles ne se voyait depuis aucun écran : un projet
 * masqué dans l'interface restait annoncé aux agents, un verrou d'écriture
 * posé par l'un n'était pas vu par l'autre. Le plan « Vérifier & Corriger »
 * fait de cette clé l'identité canonique d'un livrable — une quatrième copie
 * serait une quatrième vérité.
 *
 * L'empreinte cherchée est l'expression de lettre de lecteur SUIVIE d'un
 * slash (`[a-z]:\/`), avec ou sans majuscules dans la classe : c'est ce qui
 * distingue une règle d'identité de chemin d'un test de racine de disque
 * (`[a-z]:$`, légitime dans `isDriveRoot`). Le fichier source de la règle est
 * passé en `skipFiles` par le package qui l'héberge ; ailleurs, rien n'est
 * permis.
 */
export function scanForProjectKeyCopies(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    pattern: /\[(?:a-z|A-Z|a-zA-Z|A-Za-z)\]:\\\//,
    rule: 'project-key-copy',
  });
}

/**
 * Le dossier de Nodal se calcule en UN endroit : `packages/shared/src/nodal-home.ts`
 * (`nodalHome`, `nodalHomePath`, `nodalHomeEntry`).
 *
 * Il avait une vingtaine de copies `join(homedir(), <le nom du dossier>, …)`
 * (CLI, secrets, web, bac à sable, banc). Une copie de plus ignore
 * `NODALAI_HOME` : une seconde instance lit alors la clé maîtresse ou la base
 * de la première, sans que rien ne rougisse.
 *
 * L'empreinte est le nom du dossier comme SEGMENT littéral : seul entre deux
 * guillemets simples, doubles ou obliques, comme un argument de `join`. Un message ou un
 * commentaire qui écrit `~/.nodalai/config.json` n'est pas un segment et n'est
 * pas visé. Non attrapé : un nom assemblé à l'exécution.
 *
 * Seule exception, passée en `skipFiles` : `test-kit/src/real-postgres.ts`.
 * test-kit ne peut pas dépendre de shared (shared dépend de test-kit pour ses
 * tests) ; ses clusters de test évitent les ports de l'installation PAR DÉFAUT.
 */
export function scanForNodalHomeCopies(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    pattern: /['"`]\.nodalai['"`]/,
    rule: 'nodal-home-copy',
  });
}

/**
 * A program of the install calls the install's own servers on the address
 * they listen on, never on a name: `@nodal-agents/shared/own-server`
 * (`ownServerUrl`, `installServerUrl`). Such a call carries the install's
 * secret, and `localhost` may resolve to `::1` first, where Nodal's servers
 * do not listen in the default mode: whatever else answers there gets it.
 *
 * The fingerprint is an address built from the name `localhost` and a port
 * held in a variable (a template placeholder right after `localhost:`), the
 * name in the host position of a URL: after `//`, or after the `@` of its
 * credentials (`postgresql://user:pw@localhost:<port>`, missed until the
 * embedded database's URL was found built that way). The form every copy took (the
 * runner's self-call, the CLI's dashboard probes, the release smokes). A
 * literal port (`localhost:11434`) is a third-party default (a local model
 * server), not one of the install's ports, and is not aimed at.
 *
 * The addresses a BROWSER is given (launch links, the address printed for a
 * person, the dashboard's public address) are built from the name on
 * purpose: changing them changes the OAuth redirect addresses registered at
 * providers. The caller lists each such LINE, so that a probe added next to
 * one is still seen. Not caught: an address assembled at run time from a
 * variable holding the name.
 */
export function scanForOwnServerByName(opts: ScanOptions): Violation[] {
  return scanForPattern(
    { ...opts, extensions: opts.extensions ?? EXECUTABLE_SOURCE_EXTENSIONS },
    { pattern: /(?:\/\/|@)localhost:\$\{/, rule: 'own-server-by-name' },
  );
}

/**
 * The embedded-postgres package's client methods are NAMED in one place: the
 * one function that gives them the address the database is served on
 * (`clusterClient`, test-kit's `real-postgres.ts`). The CLI names none since
 * #1297: its sessions come from packages/db (`openAdminSession`), which takes
 * no host. The package's default host is `localhost`, which can
 * resolve to `::1` first, an address Nodal does not hold for the database
 * (INSTALL_PORT_ADDRESSES); its database creation and removal helpers connect
 * there too.
 *
 * The fingerprint is the NAME, not the shape of a call: any mention of the
 * client method or of the two helpers, on any line, in code, a string or a
 * comment, whatever the syntax around it (arguments on several lines, a bound
 * or renamed method, a spread, an optional call, a computed property). The
 * caller lists the lines allowed, each with its reason. Not caught: a name
 * assembled at run time from pieces.
 *
 * This is the early warning. What the clients connect to is proven by
 * running them: `apps/cli/src/tests/db-clients-served-address.pg.test.ts`.
 */
export function scanForEmbeddedDbClientNames(opts: ScanOptions): Violation[] {
  return scanForPattern(
    { ...opts, extensions: opts.extensions ?? EXECUTABLE_SOURCE_EXTENSIONS },
    { pattern: /getPgClient|createDatabase|dropDatabase/, rule: 'embedded-db-client-name' },
  );
}

/**
 * Nothing Nodal starts is `detached` on Windows (#1274). There libuv makes a
 * detached child a process with no console, and every console program it
 * starts then opens a console WINDOW on the desktop. A program that must
 * outlive its launcher is started by `startOutliving` (apps/cli outliving.ts);
 * off Windows a child may lead its own process group.
 *
 * So `detached:` may only be `false` or the expression that is false on
 * Windows: `platform !== 'win32'`, read from `process`, `this` or a parameter
 * named `platform`. Any other value is reported: `true`, a variable, a
 * condition written another way. Lines that are comments are not read.
 * Not caught: an options object built elsewhere and spread in, or a key
 * assembled at run time.
 */
export function scanForWindowsDetachedSpawns(opts: ScanOptions): Violation[] {
  return scanForPattern(
    { ...opts, extensions: opts.extensions ?? EXECUTABLE_SOURCE_EXTENSIONS },
    {
      pattern:
        /\bdetached\s*:(?!\s*(?:false\b|(?:(?:process|this)\.)?platform\s*!==\s*['"]win32['"]))/,
      rule: 'windows-detached-spawn',
    },
  ).filter((v) => !/^(?:\/\/|\/\*|\*)/.test(v.text));
}

/**
 * The MCP tool prefix (`my-server` → `my_server`) lives in ONE place:
 * `packages/shared/src/mcp-tool-prefix.ts` (#661).
 *
 * It had six hand-written copies (adapter, approval card, skill linter, two
 * agent tabs, the add-form preview — the last one already diverging). Two
 * copies that disagree route a call to one server and name another on the
 * approval card, with nothing failing.
 *
 * Three fingerprints, each a regex literal turning characters into `_`, read
 * in every kind of source the repository can execute (EXECUTABLE_SOURCE_EXTENSIONS):
 *   - a negated alphanumeric class (`a-z0-9`, any case, any flags);
 *   - a non-word class (`\W`, or a negated `\w`);
 *   - a hyphen-only replacement on a line that names an MCP server (`mcp`,
 *     `server`) — the form a copy took in `tool-availability.ts`. Without the
 *     line condition it would flag the agents' `assign_*` names, a different
 *     rule.
 * Not caught: a pattern built with `new RegExp(...)` from a string, and a
 * hyphen-only copy on a line that names no server.
 */
export function scanForMcpToolPrefixCopies(opts: ScanOptions): Violation[] {
  const scan: ScanOptions = {
    ...opts,
    extensions: opts.extensions ?? EXECUTABLE_SOURCE_EXTENSIONS,
  };
  const rule = 'mcp-tool-prefix-copy';
  const seen = new Set<string>();
  return [
    /\/\[\^[A-Za-z0-9-]+\]\+?\/[gimsuy]*,\s*['"`]_['"`]/,
    /\/(?:\\W|\[\^\\w\])\+?\/[gimsuy]*,\s*['"`]_['"`]/,
    /(?:mcp|server)[^\n]*\/-\+?\/g[imsuy]*,\s*['"`]_['"`]/i,
  ]
    .flatMap((pattern) => scanForPattern(scan, { pattern, rule }))
    .filter((v) => {
      const key = `${v.file}:${v.line}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * Une surface qui MUTE le disque doit passer par le seam d'intention.
 *
 * Le plan « Vérifier & Corriger » tient sur une promesse : au moment où un
 * livrable est prouvé, tout ce qui l'a changé est connu. Cette promesse ne
 * tient pas par discipline. Elle tient parce qu'il n'existe qu'UN endroit où
 * un enfant qui écrit est lancé — `executeTool` pour les outils, le helper
 * d'intention pour le runtime CLI — et parce qu'un `spawn(` recopié ailleurs
 * est refusé mécaniquement plutôt que remarqué en review.
 *
 * Ce que la règle attrape est précis : une NOUVELLE façon d'écrire sur le
 * disque, ajoutée à côté de celles qui posent l'intention. Un tel ajout ne
 * casse rien, ne fait rougir aucun test de comportement, et rend simplement
 * une partie du travail invisible à la vérification — le pire mode de panne
 * du plan, puisqu'il produit un verdict vert sur un livrable non prouvé.
 *
 * Le `pattern` est un paramètre, jamais une constante : les deux applications
 * cherchent des empreintes différentes (`/\bspawn\(/` dans `packages/tools`,
 * `/binding\.run\(/` dans `apps/runner`), et une règle par package aurait
 * redonné deux copies à faire diverger. Les fichiers qui HÉBERGENT le lanceur
 * légitime sont passés en `skipFiles` par le package qui les porte : la liste
 * est courte, nommée, et sa longueur est ce qu'on surveille.
 *
 * Rappel utile au lecteur : `skipFiles` épargne un FICHIER, pas un
 * comportement. Retirer l'appel au helper d'intention dans un fichier épargné
 * ne fait pas rougir cette règle — c'est le test de câblage du package qui
 * s'en charge, et les deux gardes sont complémentaires par construction.
 */
export function scanForMutatingSpawnOutsideIntent(opts: ScanOptions, pattern: RegExp): Violation[] {
  return scanForPattern(opts, { pattern, rule: 'mutating-spawn-outside-intent' });
}

/**
 * Tout git que Nodal lance pour lui-même passe par UN lanceur :
 * `runInternalGit` / `spawnInternalGit` (`packages/shared/src/internal-git.ts`).
 * Lui seul pose la configuration fixe, écarte celle de l'utilisateur et du
 * système, et nettoie l'environnement ; un git lancé à côté n'aurait rien de
 * tout cela, et aucun test de comportement ne le verrait.
 *
 * Ce que la règle attrape, dans le code livré (les fichiers de test ne sont
 * pas lus : ils lancent git en direct pour poser leurs dépôts) :
 *   - la résolution du binaire de git (`resolveGitBinary`, le sous-chemin
 *     `git-binary`) utilisée hors du lanceur : sans elle, pas de chemin
 *     absolu de git à lancer ;
 *   - `git` nommé comme programme d'un appel qui lance un processus
 *     (`execFile`, `spawn`, `exec`, leurs variantes synchrones, `fork`, et la
 *     méthode du même nom d'un lanceur de programmes), même sur plusieurs
 *     lignes ;
 *   - `git` passé en premier argument d'un appel QUELCONQUE suivi d'une liste
 *     d'arguments (`run('git', [...])`) : le même lancement sous un autre nom
 *     (`const run = promisify(execFile)`, un import renommé), la forme qu'il
 *     a eue dans `packages/checkpoints` jusqu'au lanceur.
 *
 * Les commandes git qu'un AGENT lance (`run_command`) ne sont pas concernées :
 * elles passent par l'outil de l'agent, sous ses règles, et ne nomment pas git
 * dans le code. Le fichier du lanceur est passé en `skipFiles` par le paquet
 * qui l'héberge ; ailleurs, rien n'est permis.
 */
export const GIT_SPAWN_RULES: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  {
    rule: 'git-binary-outside-launcher',
    pattern:
      /from\s+['"](?:@nodal-agents\/shared\/git-binary|\.{1,2}\/(?:[\w.-]+\/)*git-binary)['"]|\bresolveGitBinary\s*\(/g,
  },
  {
    rule: 'git-spawn-outside-launcher',
    pattern:
      /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)\s*\(\s*['"`]git(?:\.exe)?(?:['"`]|\s)/g,
  },
  {
    rule: 'git-spawn-outside-launcher',
    pattern: /\(\s*['"`]git(?:\.exe)?['"`]\s*,\s*\[/g,
  },
];

/**
 * Every write to disk of a package goes through ONE module (in
 * `packages/tools`: `builtin/file-ops/guarded-fs.ts`), which runs the guard
 * on each path it writes. A write made beside it would skip the guard, and no
 * behaviour test would notice.
 *
 * What the rule refuses, in shipped code (test files are not read: they set
 * up their trees with direct writes), outside the files the package names:
 *   - a named import of a writing function from `fs` / `fs/promises` (with or
 *     without `node:`), its `Sync` form included, aliased, even across lines;
 *   - a named import of `open` / `openSync`, WHATEVER the flag: a descriptor
 *     opened for writing (`FileHandle.writeFile`, a computed flag) is not
 *     visible to a scan of the call. A reader that needs a descriptor takes
 *     it from the guarded module (`openForReading`);
 *   - a namespace or default import of `fs` (`import * as fs`, `import fs`),
 *     a `require('fs')` or an `import('fs')`: through them any writer is
 *     reachable without being named in the import;
 *   - a RE-EXPORT of `fs` (`export * from 'fs'`, `export { writeFile } from
 *     'fs'`, `export { default as fs } from 'fs'`): the writer would then be
 *     imported from a module of the package, out of this rule's sight;
 *   - any use of `getBuiltinModule` (`process.getBuiltinModule('fs')` hands
 *     over the whole module without an import), whatever its argument.
 *
 * What it CANNOT see, said as a category so no one reads more into a green
 * test: the scanner reads the TEXT of the package's import, `require`,
 * `import()` and re-export statements, and `getBuiltinModule`. Anything that
 * obtains `fs`, or a write, some other way at run time is out of its sight.
 * Known examples: a `require` obtained under another name (`createRequire`),
 * a module name computed at run time, a third-party library that writes a
 * path it is handed, a native addon, a child process. In `packages/tools`
 * none of the writers hands a path to write to anything else today (the PDF,
 * the speech and the Office files are rendered to bytes, then written through
 * the guarded module), and the resolution layer (`resolveWritePath`) judges
 * every target a tool declares before anything runs.
 *
 * The file that hosts the guarded writes is passed in `skipFiles` by the
 * package that owns it, with any other file whose writes go to paths Nodal
 * chooses itself; the list is short, named, and its length is what is watched.
 */
const FS_WRITERS = [
  'writeFile',
  'appendFile',
  'rename',
  'unlink',
  'rm',
  'rmdir',
  'mkdir',
  'mkdtemp',
  'copyFile',
  'cp',
  'link',
  'symlink',
  'truncate',
  'utimes',
  'lutimes',
  'chmod',
  'lchmod',
  'chown',
  'lchown',
  'createWriteStream',
  'open',
  'promises',
] as const;

const FS_MODULE = String.raw`['"](?:node:)?fs(?:\/promises)?['"]`;

export const FS_WRITE_RULES: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  {
    rule: 'fs-write-import-outside-guard',
    pattern: new RegExp(
      String.raw`import\s+(?!type\b)[^;]*?\{[^}]*\b(?:${FS_WRITERS.join('|')})(?:Sync)?\b[^}]*\}\s*from\s*${FS_MODULE}`,
      'g',
    ),
  },
  {
    rule: 'fs-namespace-outside-guard',
    pattern: new RegExp(
      String.raw`import\s+(?!type\b)(?:\*\s*as\s+\w+|\w+)\s*(?:,\s*\{[^}]*\})?\s*from\s*${FS_MODULE}|\b(?:require|import)\s*\(\s*${FS_MODULE}\s*\)`,
      'g',
    ),
  },
  {
    rule: 'fs-reexport-outside-guard',
    pattern: new RegExp(
      String.raw`export\s+(?!type\b)(?:\*(?:\s+as\s+\w+)?|\{[^}]*\b(?:default|${FS_WRITERS.join('|')})(?:Sync)?\b[^}]*\})\s*from\s*${FS_MODULE}`,
      'g',
    ),
  },
  {
    rule: 'fs-builtin-module-outside-guard',
    pattern: /\bgetBuiltinModule\b/g,
  },
];

export function scanForFsWritesOutsideGuard(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP).filter(
    (f) => !isSkipped(f, opts.skipFiles ?? []) && !TEST_FILE.test(f),
  );
  const out: Violation[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf-8');
    const lines = text.split('\n');
    for (const { rule, pattern } of FS_WRITE_RULES) {
      for (const m of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
        // A named import that only brings in a TYPE (`type FileHandle`) or a
        // reader whose name contains a writer's (`readlink` vs `link`) is
        // handled by the word boundaries above; a `type`-only member is not.
        if (rule === 'fs-write-import-outside-guard' && onlyTypeWriters(m[0])) continue;
        const line = text.slice(0, m.index).split('\n').length;
        out.push({ file, line, text: (lines[line - 1] ?? '').trim().slice(0, 120), rule });
      }
    }
  }
  return out;
}

/** True when every writer named in this import is imported as `type X`. */
function onlyTypeWriters(importText: string): boolean {
  const members = (/\{([^}]*)\}/.exec(importText)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const writer = new RegExp(String.raw`^(?:type\s+)?(?:${FS_WRITERS.join('|')})(?:Sync)?\b`);
  const writers = members.filter((m) => writer.test(m));
  return writers.length > 0 && writers.every((m) => m.startsWith('type '));
}

/** Un fichier de test : il pose ses dépôts avec un git en direct, c'est son droit. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function scanForGitSpawnOutsideLauncher(opts: ScanOptions): Violation[] {
  const files = collectTsFiles(
    opts.srcDir,
    opts.skipDirs ?? DEFAULT_SKIP,
    [],
    opts.extensions ?? EXECUTABLE_SOURCE_EXTENSIONS,
  ).filter((f) => !isSkipped(f, opts.skipFiles ?? []) && !TEST_FILE.test(f));
  const out: Violation[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf-8');
    const lines = text.split('\n');
    for (const { rule, pattern } of GIT_SPAWN_RULES) {
      for (const m of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
        const line = text.slice(0, m.index).split('\n').length;
        out.push({ file, line, text: (lines[line - 1] ?? '').trim().slice(0, 120), rule });
      }
    }
  }
  return out;
}

/**
 * Le scanner MULTILIGNE — pour les motifs qu'un appel Drizzle étale sur
 * plusieurs lignes (`.update(agentJobs)\n  .set({\n    status: …`). Le scanner
 * ligne par ligne ci-dessus les rate par construction.
 *
 * La ligne rapportée est celle où le motif COMMENCE ; le texte, sa première
 * ligne. Le motif est passé en paramètre comme pour les autres scanners : une
 * règle = un motif nommé, jamais une constante enfouie ici.
 */
export function scanForMultilinePattern(
  opts: ScanOptions,
  spec: { pattern: RegExp; rule: string },
): Violation[] {
  const files = collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP).filter(
    (f) => !isSkipped(f, opts.skipFiles ?? []),
  );
  const flags = spec.pattern.flags.includes('g') ? spec.pattern.flags : `${spec.pattern.flags}g`;
  const out: Violation[] = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf-8');
    for (const m of src.matchAll(new RegExp(spec.pattern.source, flags))) {
      const line = src.slice(0, m.index ?? 0).split('\n').length;
      out.push({
        file,
        line,
        text: (m[0].split('\n')[0] ?? '').trim().slice(0, 120),
        rule: spec.rule,
      });
    }
  }
  return out;
}

// ─── Plan « Vérifier & Corriger » : une seule porte terminale, une seule sortie ──

/**
 * Une écriture DIRECTE du statut terminal de succès sur `agent_jobs`.
 *
 * La primitive terminale (`apps/runner/src/job/finalize.ts`) est la seule
 * porte par laquelle un job finit en succès : c'est elle qui calcule et
 * journalise la décision de vérification et commet l'intention de livrer
 * avec le statut. Un `.update(agentJobs)` qui pose `status: 'completed'` (ou
 * un statut porté par une variable) ailleurs contourne tout cela sans faire
 * rougir un seul test de comportement.
 *
 * Les seuls fichiers légitimes sont passés en `skipFiles` par l'appelant : la
 * primitive, et l'écriture interne qu'elle appelle (`completeJob`, dans
 * state.ts) — dont la règle compagne `scanForCompleteJobCallers` garantit
 * qu'elle n'a AUCUN autre appelant.
 */
export const DIRECT_TERMINAL_COMPLETED_PATTERN =
  /\.update\(agentJobs\)[\s\S]{0,400}?status:\s*(?:'completed'|rootStatus|[a-zA-Z]+Status)/;

export function scanForDirectTerminalCompleted(opts: ScanOptions): Violation[] {
  return scanForMultilinePattern(opts, {
    pattern: DIRECT_TERMINAL_COMPLETED_PATTERN,
    rule: 'no-direct-terminal-completed',
  });
}

/** Un appel à `completeJob(` — l'écriture interne de la primitive, qui n'a pas d'autre appelant. */
export function scanForCompleteJobCallers(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    pattern: /\bcompleteJob\(/,
    rule: 'no-complete-job-caller-outside-primitive',
  });
}

/**
 * Un envoi de canal. Le résultat TERMINAL d'un job ne part que par l'outbox
 * (`delivery/outbox.ts`) — réclamé, borné, repris. Les envois NON terminaux
 * (une demande d'approbation, une transition de l'onglet Code, un
 * rappel de cron, le poller) sont passés en `skipFiles` par l'appelant :
 * une allowlist EXPLICITE et courte, dont la longueur est ce qu'on surveille.
 */
/**
 * L'allowlist des envois NON terminaux du runner (chemins relatifs à
 * `apps/runner/src`) — UNE liste, lue par le test d'architecture du runner ET
 * par le banc d'essai (#637 : chacun en portait une copie, et un ajout
 * légitime dans l'une faisait rougir l'autre).
 */
export const RUNNER_NON_TERMINAL_SENDERS = [
  'delivery/outbox.ts',
  'approvals/notify.ts',
  // #637 — réécrit une carte d'approbation quand sa demande est tranchée.
  'approvals/card-settlement.ts',
  // 0145 — la question d'un serveur MCP remplie depuis un canal : lit ce que
  // le canal peut porter (boutons), et dit dans la conversation pourquoi une
  // valeur tapée n'est pas prise. Aucun résultat de job n'y passe.
  'approvals/elicitation-card-view.ts',
  'approvals/elicitation-channel.ts',
  'notify/code-transitions.ts',
  'cron/run-schedules.ts',
  'cron/reset-orphans.ts',
  'telegram/poller.ts',
] as const;

export const TERMINAL_SEND_PATTERN =
  /\.sendText\(|\.sendMedia\(|getAdapter\(|sendTelegramMessage\(/;

export function scanForTerminalSendOutsideOutbox(opts: ScanOptions): Violation[] {
  return scanForPattern(opts, {
    pattern: TERMINAL_SEND_PATTERN,
    rule: 'no-terminal-send-outside-outbox',
  });
}

/**
 * Un littéral de type de livrable dans un fichier qui n'a pas le droit d'en
 * connaître : la primitive terminale n'appelle que le registre des
 * vérificateurs. Le seul fichier autorisé à porter `'code_project'` est le
 * vérificateur qui le sert.
 */
export const DELIVERABLE_TYPE_LITERAL_PATTERN =
  /'(?:code_project|office_file|document|outbound_action|other)'/;

export function scanFilesForDeliverableTypeLiterals(files: readonly string[]): Violation[] {
  const out: Violation[] = [];
  for (const file of files) {
    readFileSync(file, 'utf-8')
      .split('\n')
      .forEach((line, i) => {
        if (DELIVERABLE_TYPE_LITERAL_PATTERN.test(line)) {
          out.push({
            file,
            line: i + 1,
            text: line.trim().slice(0, 120),
            rule: 'primitive-mentions-no-deliverable-type',
          });
        }
      });
  }
  return out;
}

/**
 * Every source file of the package, concatenated.
 *
 * For the rare assertion that is POSITIVE — "this adapter must import the
 * official SDK" — which a violation scanner cannot express.
 */
export function readSource(opts: ScanOptions): string {
  return collectTsFiles(opts.srcDir, opts.skipDirs ?? DEFAULT_SKIP)
    .filter((f) => !isSkipped(f, opts.skipFiles ?? []))
    .map((f) => readFileSync(f, 'utf-8'))
    .join('\n');
}

/**
 * Throw with the offending lines when a scan found anything.
 *
 * Throws rather than calling `expect` so this package stays free of a test
 * runner — the same reason `executeTool` is injected into the gate harness.
 */
export function assertNoViolations(label: string, violations: readonly Violation[]): void {
  if (violations.length > 0) throw new Error(formatViolations(label, violations));
}

/** Readable failure text for a non-empty violation list. */
export function formatViolations(label: string, violations: readonly Violation[]): string {
  return (
    `${label} — ${violations.length} violation(s) :\n` +
    violations.map((v) => `  ${v.file}:${v.line} [${v.rule}]\n    ${v.text}`).join('\n')
  );
}

/**
 * Every place a source file names a module as something to LOAD or RESOLVE:
 * the exact specifier in a string (`'pkg'`, `"pkg/sub"`, `` `pkg` ``) or a path
 * segment that leads into it (`node_modules/pkg/…`). The whole file is read,
 * comments removed, so a multi-line `import`, a `require`, a `createRequire`
 * resolution or a computed path are caught alike — only the module's NAME is
 * needed to reach it, and that name is what this scan looks for.
 *
 * Prose that mentions the name (an error message, `@pkg/sub` platform
 * packages, `pkg-other` file names) does not fire: a load needs the bare name
 * between quotes or path separators.
 *
 * Born from issue #698: a module whose mere evaluation rewrites the process
 * exit code must be loaded through one door, and a line-based import regex let
 * computed imports pass.
 */
export function scanForModuleReferences(opts: {
  srcDirs: readonly string[];
  moduleName: string;
  /** Absolute paths allowed to name the module, matched by suffix. */
  allowFiles: readonly string[];
}): Violation[] {
  const name = opts.moduleName.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  const pattern = new RegExp(
    String.raw`(?:['"${'`'}]${name}(?:/[^'"${'`'}\n]*)?['"${'`'}])|(?:[/\\]${name}(?=[/\\'"${'`'}]))`,
    'g',
  );
  const out: Violation[] = [];
  for (const srcDir of opts.srcDirs) {
    const files = collectTsFiles(srcDir, [], [], EXECUTABLE_SOURCE_EXTENSIONS).filter(
      (f) => !isSkipped(f, opts.allowFiles),
    );
    for (const file of files) {
      const source = stripComments(readFileSync(file, 'utf-8'));
      for (const m of source.matchAll(pattern)) {
        const line = source.slice(0, m.index).split('\n').length;
        out.push({
          file,
          line,
          text: source.split('\n')[line - 1]!.trim().slice(0, 120),
          rule: `module-reference:${opts.moduleName}`,
        });
      }
    }
  }
  return out;
}

/**
 * Comments blanked out, line breaks kept so line numbers still match. Naive on
 * purpose: `//` inside a string ends nothing it should not, because a line
 * comment is only taken when what precedes it is not a quote or a colon
 * (`'http://…'`).
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}
