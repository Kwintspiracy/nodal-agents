// cli-embedded-postgres.ts — le harnais charge `embedded-postgres` par la porte
// d'apps/cli, et par aucune autre (issue #698).
//
// Le paquet n'est une dépendance que d'apps/cli (c'est le Postgres embarqué de
// `nodal-agents up`), et `apps/cli/src/lib/embedded-postgres-module.ts` est le
// seul fichier du produit qui le nomme : il le RÉSOUT et trouve ses programmes,
// il n'évalue jamais son module (#1297). Les tests, eux, ont encore besoin du
// module (les vrais clusters de test, la fixture qui imite une version d'avant
// #1263) : c'est ICI qu'il est chargé, et nulle part ailleurs, et ce fichier
// retire à chaque chargement le `beforeExit` qui finit le processus par
// `process.exit(0)` (`keepExitCode`, ci-dessous, en anglais comme à
// l'origine). Un chargement par un autre chemin rendait 0 à tout run vitest
// rouge contenant un `.pg` (#698).
//
// Le module est importé par CHEMIN, calculé depuis ce fichier : test-kit ne
// dépend d'aucun paquet du workspace (il est la devDependency de tous), et un
// `package.json` de plus n'est pas la bonne réponse à un besoin de test.

import { createRequire } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

/** La surface du module d'apps/cli que le harnais utilise — typée ici, sans dépendre d'apps/cli. */
export interface CliEmbeddedPostgres {
  resolveEmbeddedPostgresEntry(): string;
  importEmbeddedPostgres(): Promise<unknown>;
  importEmbeddedPostgresBinaries(): Promise<Record<string, unknown> | undefined>;
}

/** Le chemin du module, exporté pour les messages d'erreur. */
export const CLI_EMBEDDED_POSTGRES_MODULE: string = join(
  resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'),
  'apps',
  'cli',
  'src',
  'lib',
  'embedded-postgres-module.ts',
);

type ProductSide = Pick<
  CliEmbeddedPostgres,
  'resolveEmbeddedPostgresEntry' | 'importEmbeddedPostgresBinaries'
>;

export async function cliEmbeddedPostgres(): Promise<CliEmbeddedPostgres> {
  const mod = (await import(pathToFileURL(CLI_EMBEDDED_POSTGRES_MODULE).href)) as Partial<
    Record<keyof ProductSide, unknown>
  >;
  for (const name of ['resolveEmbeddedPostgresEntry', 'importEmbeddedPostgresBinaries'] as const) {
    if (typeof mod[name] !== 'function') {
      throw new Error(
        `REAL_POSTGRES_UNAVAILABLE: ${name} absent de ${CLI_EMBEDDED_POSTGRES_MODULE}`,
      );
    }
  }
  const product = mod as ProductSide;
  return {
    resolveEmbeddedPostgresEntry: () => product.resolveEmbeddedPostgresEntry(),
    importEmbeddedPostgresBinaries: () => product.importEmbeddedPostgresBinaries(),
    // The module itself, resolved where apps/cli resolves it, its exit-code
    // hook repaired at once.
    importEmbeddedPostgres: async () => {
      const entry = product.resolveEmbeddedPostgresEntry();
      const loaded = (await import(pathToFileURL(entry).href)) as { default: unknown };
      keepExitCode(entry);
      return loaded.default;
    },
  };
}

// ── The repair of `embedded-postgres`'s exit hook ─────────────────────────────
//
// `embedded-postgres@18.3.0-beta.17` registers `async-exit-hook` the moment its
// module is evaluated (`dist/index.js`: `AsyncExitHook(gracefulShutdown)`), and
// that hook listens to `beforeExit` and answers it with `process.exit(0)`. An
// explicit code wins over `process.exitCode`, so ANY process that merely loads
// the package and then ends naturally exits 0, whatever it had decided.
//
// Vitest is exactly such a process: a failing run sets `process.exitCode = 1`
// and lets the event loop drain. The `pg` project's `globalSetup` loads the
// package in vitest's MAIN process, so every run holding a `*.pg.test.ts` file
// reported its failures and exited 0 — turbo counted the task successful and
// the Linux CI went green on a red test (run 37429428426, issue #698).
//
// The hook's `beforeExit` handler is therefore REPLACED after every load,
// through async-exit-hook's own API. It is found by WHAT it is, not by when it
// appeared: a load that happened earlier, by any other path, is undone too.
// The replacement does exactly what the original did — run the package's
// `gracefulShutdown` to completion, then exit — with the code the process had
// decided instead of 0. Unhooking without replacing is not enough: the
// package's `exit` handler then becomes the first to run, calls
// `gracefulShutdown` without its callback, and the process dies on
// `TypeError: done is not a function` (seen in pack-smoke, run 37433850617).
// The signal hooks, which carry a real code, stay as they are: a test process
// that loads the module ends with 128+n on a signal.

/** The surface of `async-exit-hook@2.0.1` used here. */
interface AsyncExitHook {
  hookedEvents(): string[];
  unhookEvent(event: string): void;
  /** Runs every registered hook, then `process.exit(code)`, when `event` is emitted. */
  hookEvent(event: string, code: number): void;
}

/**
 * The event our `beforeExit` replacement emits to run the package's shutdown
 * with the process's own code. Hooked once, at the first natural exit, since
 * async-exit-hook binds a code when the event is hooked.
 */
const NATURAL_EXIT = 'nodal-agents:embedded-postgres-natural-exit';

/**
 * Marks the hook instance as already given its replacement. A process-wide
 * symbol on the hook itself, because this file can be evaluated more than once
 * in one process (vitest's module graph next to Node's).
 */
const REPLACED = Symbol.for('nodal-agents.embedded-postgres.before-exit-replaced');

/**
 * Replaces async-exit-hook's `beforeExit` handler — the one that turns a
 * natural exit into `process.exit(0)` — by one that exits with the process's
 * own code. The hook is resolved from the package's own directory, so it is
 * the very instance the package registered with. A hook that cannot be found
 * or no longer has this API is an error, never a no-op: the exit code would
 * silently be at the package's mercy again.
 */
function keepExitCode(entry: string): void {
  let loaded: unknown;
  try {
    loaded = createRequire(entry)('async-exit-hook');
  } catch (err) {
    throw new Error(
      `EMBEDDED_POSTGRES_EXIT_HOOK_UNKNOWN: async-exit-hook not found next to ${entry} ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const candidate = loaded as Partial<AsyncExitHook> & { [REPLACED]?: true };
  if (
    typeof candidate.hookedEvents !== 'function' ||
    typeof candidate.unhookEvent !== 'function' ||
    typeof candidate.hookEvent !== 'function'
  ) {
    throw new Error(
      `EMBEDDED_POSTGRES_EXIT_HOOK_UNKNOWN: async-exit-hook next to ${entry} has no hookedEvents/unhookEvent/hookEvent`,
    );
  }
  const hook = candidate as AsyncExitHook & { [REPLACED]?: true };
  if (hook.hookedEvents().includes('beforeExit')) hook.unhookEvent('beforeExit');
  if (hook.hookedEvents().includes('beforeExit')) {
    throw new Error(
      `EMBEDDED_POSTGRES_EXIT_HOOK_STUCK: beforeExit still hooked after unhook (${entry})`,
    );
  }
  if (hook[REPLACED]) return;
  hook[REPLACED] = true;
  // Node hands `beforeExit` listeners the exit code the process is heading for.
  process.on('beforeExit', (code: number) => {
    if (hook.hookedEvents().includes(NATURAL_EXIT)) return;
    hook.hookEvent(NATURAL_EXIT, code);
    (process as NodeJS.EventEmitter).emit(NATURAL_EXIT, code);
  });
}
