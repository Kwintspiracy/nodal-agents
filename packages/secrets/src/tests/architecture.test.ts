// @nodal-agents/secrets — architecture invariant tests.
//
// This package had NO architecture test. That gap is how a personal agent slug
// reached shipped source: the guard existed in 15 packages and this was not one
// of them, so nothing looked at it. Wiring it up is the point of
// @nodal-agents/test-kit — one scanner, every package, no local copies to drift.

import { describe, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scanForAgentSlugs,
  scanForHardcodedUuids,
  scanForDbDriverImports,
  scanForUserFacingStrings,
  assertNoViolations,
  scanForPattern,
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

  it('a master key file is created in ONE place: the start check, which looks at the database first @cap:installer-et-demarrer/moteur', () => {
    // A key minted beside a database that already holds secrets makes them
    // unreadable for good. `encrypt` and `decrypt` never create one; the
    // check (packages/db, master-key-guard.ts) is the only caller of the
    // creator, in apps/, packages/ and scripts/.
    const repo = join(srcDir, '..', '..', '..');
    const found = ['apps', 'packages', 'scripts'].flatMap((root) =>
      scanForPattern(
        {
          srcDir: join(repo, root),
          skipDirs: ['tests', '__tests__'],
          skipFiles: [
            'packages/secrets/src/index.ts',
            'packages/db/src/queries/master-key-guard.ts',
          ],
          extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs'],
        },
        { pattern: /\bcreateMasterKeyFile\b/, rule: 'master-key-created-elsewhere' },
      ),
    );
    assertNoViolations('clé maîtresse créée hors de la vérification de démarrage', found);
  });
});
