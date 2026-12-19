/**
 * dependency-cruiser config — enforces Nodal-Agents architecture rules.
 * See README.md for the full rationale.
 */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies are forbidden.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'Orphaned modules (not imported anywhere) usually indicate dead code.',
      from: {
        orphan: true,
        pathNot: [
          '(^|/)\\.[^/]+\\.(js|cjs|mjs|ts|json)$',
          '\\.d\\.ts$',
          '(^|/)tsconfig\\.json$',
          '(^|/)(eslint|babel|jest|vitest|playwright|tailwind|postcss|next|turbo)\\.config\\.[^/]+$',
          // Next.js App Router conventions: page.tsx, layout.tsx, route.ts, etc. are routed by filesystem, not imports.
          '(^|/)app/.+/(page|layout|loading|error|not-found|template|default)\\.tsx?$',
          '(^|/)app/.+/route\\.ts$',
          '(^|/)app/(page|layout|loading|error|not-found|template|default|globals)\\.(tsx?|css)$',
          '(^|/)proxy\\.ts$',
          '(^|/)next-env\\.d\\.ts$',
          // Workflow bench fixtures: projects COPIED into a workspace before a trial, never imported.
          '^packages/bench/fixtures/',
        ],
      },
      to: {},
    },
    {
      name: 'apps-cant-import-other-apps',
      severity: 'error',
      comment: 'apps/* must not depend on other apps/* (communicate via DB or HTTP API only).',
      from: { path: '^apps/([^/]+)/' },
      to: {
        path: '^apps/',
        // Same app is fine — only block crossing into a *different* app dir.
        pathNot: '^apps/$1/',
      },
    },
    {
      name: 'packages-cant-import-apps',
      severity: 'error',
      comment: 'packages/* must not depend on apps/* (apps consume packages, not the other way).',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'only-db-imports-pg',
      severity: 'error',
      comment: 'Only packages/db may import postgres clients directly.',
      from: { pathNot: '^packages/db/' },
      to: { path: 'node_modules/(pg|postgres|drizzle-orm)(/|$)' },
    },
    {
      name: 'adapters-only-import-tools-shared',
      severity: 'error',
      comment:
        'packages/adapters/* may only import from packages/tools, packages/shared, and other adapters via shared.',
      from: {
        path: '^packages/adapters/',
        // Test files are exempt, as in `no-runner-delivery-direct` below: the
        // rule is about what an adapter SHIPS, and a suite importing a test
        // harness (@nodal-agents/test-kit) is not a production dependency.
        // The harness itself imports no product package, so it adds no edge.
        pathNot: '\\.(test|spec)\\.(ts|tsx|js|mjs)$',
      },
      to: {
        path: '^packages/(?!tools|shared|adapters)',
      },
    },
    {
      name: 'no-runner-delivery-direct',
      severity: 'error',
      comment:
        'runner and orchestration must not import delivery internals directly (deliver.ts, format.ts, delivery-stub). ' +
        'Delivery is invoked via the tool layer or a dedicated service, never by pulling raw helpers into the runner.',
      from: {
        path: '^(apps/runner|packages/orchestration)/',
        pathNot: '\\.(test|spec)\\.(ts|tsx|js|mjs)$',
      },
      to: {
        path: '@nodal-agents/delivery/(deliver|format|delivery-stub)',
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // Build OUTPUT, not source: the gate judges the repository's code, so a
    // build output never enters its graph. ONE definition covers them all: a
    // folder named like a build output (`dist/` from tsup and tsc, `.next/`
    // and `.next-studio/` from Next, `out/` the docs site's static export),
    // at any depth, UNLESS an earlier segment is `node_modules/`.
    //   - Why: after a build, `apps/cli/dist/index.js` (a bundle that inlines
    //     packages/db) imports `pg` and turned only-db-imports-pg red, while a
    //     fresh checkout was green. And every emitted chunk is by definition
    //     imported by nothing (`out/` alone gave 25 of 26 no-orphans warnings):
    //     warnings nobody can act on train people to ignore the report.
    //   - The `node_modules` exception is the point: an npm module is a leaf
    //     the rules need (only-db-imports-pg targets one), and many of the
    //     graph's npm leaves sit under a `dist/` folder. Dropping them would
    //     strip the only edge of every source file that imports nothing else
    //     (the loose `(^|/)(...|dist)/` took no-orphans from 1 warning to 10)
    //     and would disarm the rule the day pg, postgres or drizzle-orm ships
    //     its entry under `dist/`. It is a lookbehind on the whole prefix, so
    //     a `node_modules` copied INSIDE a build output (Next's
    //     `.next/standalone/node_modules/`) is still build output: the build
    //     segment comes first.
    //   - The same segment test covers `./.next/...`, the name an unresolved
    //     import of apps/web/next-env.d.ts (tracked) keeps before any build, so
    //     the graph is the same with and without a build.
    //   - Limit: a SOURCE folder named `dist` or `out` would be dropped too.
    //     The test that reads this definition fails if git tracks a file under
    //     such a folder.
    // scripts/tests/depcruise-build-output.test.mjs proves it: a path table,
    // the engine itself on a throwaway tree with and without a build (same
    // graph, same violation of a real rule), and every file git tracks.
    exclude: {
      path: '(?<!(?:^|/)node_modules/.*)(?:^|/)(?:dist|\\.next|\\.next-studio|out)/',
    },
    // Not tsconfig.json: this one adds apps/web's `@/*` path alias, which the
    // root config does not carry. See tsconfig.depcruise.json for why.
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    // Follow import type { ... } statements — otherwise type-only modules appear as orphans
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
    reporterOptions: {
      dot: { theme: { graph: { rankdir: 'LR' } } },
    },
  },
};
