// embedded-postgres-module.ts — the ONE file of the product that names `embedded-postgres`.
//
// The product takes only the package's PROGRAMS: where `pg_ctl`, `initdb`
// and `postgres` are, as the package's own `binary.js` finds them
// (`importEmbeddedPostgresBinaries`). It never evaluates the package's module
// (`dist/index.js`): that module registers `async-exit-hook` when it is
// evaluated, which
//   · answers `beforeExit` with `process.exit(0)`, so a process that ends
//     naturally exits 0 whatever it had decided (#698), and
//   · answers SIGINT, SIGTERM, SIGHUP and SIGBREAK by running the package's
//     shutdown, then `process.exit(128+n)` a few ticks later: since `pg_ctl`
//     starts the cluster (#1263) that shutdown has nothing to stop, and it cut
//     `up`'s own shutdown before the database was stopped (#1297).
// `pg_ctl` starts and stops the cluster (postgres-launch.ts), and the CLI's
// sessions on it come from packages/db (`openAdminSession`).
//
// The tests still need the module (test-kit's real clusters, the fixture that
// imitates a version before #1263): it is loaded there, with its `beforeExit`
// repaired, by test-kit's `cli-embedded-postgres.ts`, never from here. No
// function of the product evaluates it; `apps/cli/src/tests/architecture.test.ts`
// refuses the package's name anywhere else in the product.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** What `binary.js` hands back: absolute paths, checked by each caller. */
export type EmbeddedPostgresBinaries = Partial<Record<'pg_ctl' | 'initdb' | 'postgres', unknown>>;

/** The package's entry point, as this CLI resolves it. Throws when it is not installed. */
export function resolveEmbeddedPostgresEntry(): string {
  return createRequire(import.meta.url).resolve('embedded-postgres');
}

/**
 * The binaries of the platform package, as the package's own `binary.js` finds
 * them. `embedded-postgres` exports only `./dist/index.js`, so `binary.js` is
 * loaded by PATH, next to the entry point; it picks the right
 * `@embedded-postgres/<platform>` from ITS position — the only place pnpm makes
 * that optional dependency reachable. It does not evaluate `index.js`.
 */
export async function importEmbeddedPostgresBinaries(): Promise<
  EmbeddedPostgresBinaries | undefined
> {
  const entry = resolveEmbeddedPostgresEntry();
  const mod = (await import(pathToFileURL(join(dirname(entry), 'binary.js')).href)) as {
    default?: () => Promise<EmbeddedPostgresBinaries>;
  };
  return mod.default?.();
}
