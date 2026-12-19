// database-start-refusals.test.ts — the two refusals of the database's start
// are asked where every start goes through them, before anything is written
// (#1277, #1279).
//
// `refuseRoot` and `refuseBinaryFolder` have their own cases
// (postgres-launch.test.ts). This file proves they are CALLED, and first:
//   - root, in `withStartedDatabase`, the database stage of every `up`
//     (foreground, `--detach`, the restart of `update`): the refusal comes out,
//     and neither the probe of the binaries nor the instance's home was reached;
//   - the folder of the binaries, in `startEmbeddedPostgres`, the one start of
//     the database: a folder its programs cannot be launched from comes out
//     named, and the data folder was not created.
// The real refusals, as root in a container and from rewritten folders on
// Windows, are the `root-refusal` job of ci.yml and the
// `windows-install-folder-refusals` job of ci-windows.yml.
//
// Nothing is launched: root is answered by the test, and the binaries' folder
// is a name that no system can launch from (a `;` on Windows, a `$` at the
// creation elsewhere), refused before any program is started.

import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as LaunchModule from '../lib/postgres-launch.ts';
import type * as BinariesModule from '../lib/embedded-postgres-binaries.ts';

const isolated = await vi.hoisted(async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-start-refusals-'));
  mkdirSync(join(root, 'user'));
  process.env['NODALAI_HOME'] = join(root, 'home');
  process.env['USERPROFILE'] = join(root, 'user');
  process.env['HOME'] = join(root, 'user');
  return root;
});
afterAll(() => rmSync(isolated, { recursive: true, force: true }));

/** A folder no program can be launched from, on this system, at a creation. */
const UNLAUNCHABLE_BIN = process.platform === 'win32' ? 'C:\\no;where\\bin' : '/opt/no$where/bin';

const answers = vi.hoisted(() => ({ root: false }));

vi.mock('../lib/postgres-launch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof LaunchModule>();
  return {
    ...actual,
    refuseRoot: () => actual.refuseRoot(() => answers.root),
    clusterBinaries: async () => ({
      bin: UNLAUNCHABLE_BIN,
      initdb: join(UNLAUNCHABLE_BIN, 'initdb'),
      pgCtl: join(UNLAUNCHABLE_BIN, 'pg_ctl'),
      postgres: join(UNLAUNCHABLE_BIN, 'postgres'),
    }),
  };
});

/** What the probe of the binaries says when it is reached. */
const PROBE_REACHED = 'PROBE_OF_THE_BINARIES_REACHED';

vi.mock('../lib/embedded-postgres-binaries.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof BinariesModule>();
  return {
    ...actual,
    probeEmbeddedPostgres: async () => {
      throw new Error(PROBE_REACHED);
    },
  };
});

import { withStartedDatabase } from '../commands/up.ts';
import { startEmbeddedPostgres } from '../lib/postgres.ts';

const failureOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );

describe('root is refused first in every database stage @cap:installer-et-demarrer/moteur', () => {
  for (const detach of [false, true]) {
    it(`${detach ? 'detached' : 'foreground'}: as root, the refusal comes out before the binaries are probed and before the home exists`, async () => {
      answers.root = true;
      try {
        const message = await failureOf(withStartedDatabase({ detach }, async () => {}));
        expect({
          message: message.split(':')[0],
          home: existsSync(process.env['NODALAI_HOME']!),
        }).toEqual({ message: 'EMBEDDED_POSTGRES_ROOT_REFUSED', home: false });
      } finally {
        answers.root = false;
      }
    });
  }

  it('not root: the stage goes on, to the probe of the binaries', async () => {
    const message = await failureOf(withStartedDatabase({}, async () => {}));
    expect(message).toBe(PROBE_REACHED);
  });
});

describe('the folder of the binaries is refused before the database is created @cap:installer-et-demarrer/moteur', () => {
  it('a folder its programs cannot be launched from: named, and the data folder never created', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nodal-folder-refusal-'));
    try {
      const dataDir = join(root, 'pg-data');
      const message = await failureOf(
        startEmbeddedPostgres(dataDir, 25432, 'pw', join(root, 'logs')),
      );
      expect({
        message: message.split(':')[0],
        names: message.includes(UNLAUNCHABLE_BIN),
        created: message.includes('Nothing was created'),
        dataDir: existsSync(dataDir),
      }).toEqual({
        message:
          process.platform === 'win32'
            ? 'EMBEDDED_POSTGRES_FOLDER_UNLOADABLE'
            : 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
        names: true,
        created: true,
        dataDir: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
