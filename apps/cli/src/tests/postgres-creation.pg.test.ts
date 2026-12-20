// postgres-creation.pg.test.ts — a database creation cut short never blocks
// the next start, and nothing that could be a database is ever deleted.
//
// Review of #1217 (a P2 in `startEmbeddedPostgres`, already on main): initdb
// was run IN the data directory. Cut short (a kill, a power cut), it left a
// data directory with files and no PG_VERSION, which the next start took for
// "not created yet" and handed to initdb again, which refuses a folder that is
// not empty; or, cut after PG_VERSION was written, a cluster without its
// control file, which no start can open. Every later start failed.
//
// The cut is injected into initdb itself, through the module that launches it
// (`initCluster`, #1263): the real initdb runs, then the files a cut would not
// have written are removed, wherever the code under test had it work, and the
// call fails. So the test
// says nothing of HOW the code creates a cluster: it asks whether the next
// start opens a database.

import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerTestCluster,
  unregisterTestCluster,
  withPostgresClusterStart,
  type TestClusterEntry,
} from '@nodal-agents/test-kit';

/** What the next initdb leaves behind when it is "cut"; null: it runs whole. */
const cut: { leaves: 'before-PG_VERSION' | 'after-PG_VERSION' | null } = { leaves: null };

vi.mock('../lib/postgres-launch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/postgres-launch.ts')>();
  return {
    ...actual,
    initCluster: async (spec: Parameters<typeof actual.initCluster>[0]): Promise<void> => {
      const leaves = cut.leaves;
      cut.leaves = null;
      await actual.initCluster(spec);
      if (leaves === null) return;
      // initdb writes PG_VERSION early and the control file at the end of its
      // bootstrap: a cut leaves the tree without one or both.
      rmSync(join(spec.dataDir, 'global', 'pg_control'), { force: true });
      if (leaves === 'before-PG_VERSION') rmSync(join(spec.dataDir, 'PG_VERSION'), { force: true });
      throw new Error('initdb was cut short (test)');
    },
  };
});

const { resolvePgCtl, startEmbeddedPostgres, livePostmasterPid } =
  await import('../lib/postgres.ts');
const { findFreePort } = await import('../lib/ports.ts');
const { stopRealCluster } = await import('./cluster-probe.ts');

// Every stop of a database here goes through stopRealCluster (#1330): asked
// again while the system does not answer, within Q = STOP_QUESTIONS_BUDGET_MS
// (30 s, pinned in cluster-probe.test.ts). A case that stops one has what it
// had, plus Q, written as a number so that the test keeps its form.

const root = mkdtempSync(join(tmpdir(), 'nodal-pg-creation-'));
const port = await findFreePort('postgres', 25520);
const pgCtl = await resolvePgCtl();
const PASSWORD = 'nodal-creation-test-password';

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
function newInstall(): { dataDir: string; logDir: string } {
  const home = join(root, String(n++));
  mkdirSync(home);
  return { dataDir: join(home, 'pg-data'), logDir: join(home, 'logs') };
}

/** Start (and stop) a cluster under the machine's cluster lock, registered while it lives (#130). */
async function startOnce(dataDir: string, logDir: string): Promise<void> {
  const entry: TestClusterEntry = registerTestCluster({ dataDir, port, pgCtl });
  try {
    await withPostgresClusterStart('cli/postgres-creation', async () => {
      const handle = await startEmbeddedPostgres(dataDir, port, PASSWORD, logDir);
      try {
        expect(livePostmasterPid(dataDir)).not.toBeNull();
      } finally {
        expect((await stopRealCluster(`the stop of ${dataDir}`, () => handle.stop())).state).toBe(
          'stopped',
        );
      }
    });
  } finally {
    unregisterTestCluster(entry);
  }
}

const setup = await (async (): Promise<{ ok: boolean; reason: string }> => {
  try {
    const { dataDir, logDir } = newInstall();
    await startOnce(dataDir, logDir);
    return { ok: true, reason: '' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
})();
if (!setup.ok) console.warn(`\n[tests] SKIPPING the database creation cases: ${setup.reason}\n`);

/** What is next to the data directory: the data directory and nothing a creation left. */
const besideData = (dataDir: string): string[] =>
  readdirSync(join(dataDir, '..'))
    .filter((e) => e.startsWith('pg-data'))
    .sort();

describe('a database creation cut short @cap:installer-et-demarrer/moteur', () => {
  for (const leaves of ['before-PG_VERSION', 'after-PG_VERSION'] as const) {
    it.skipIf(!setup.ok)(
      `cut ${leaves.replace('-', ' ')}: the start says so, and the next start opens a database`,
      async () => {
        const { dataDir, logDir } = newInstall();
        cut.leaves = leaves;
        await expect(startOnce(dataDir, logDir)).rejects.toThrow(/initdb was cut short/);
        expect(livePostmasterPid(dataDir)).toBeNull();

        await startOnce(dataDir, logDir);

        expect(existsSync(join(dataDir, 'PG_VERSION'))).toBe(true);
        expect(existsSync(join(dataDir, 'global', 'pg_control'))).toBe(true);
        expect(besideData(dataDir)).toEqual(['pg-data']);
        expect(livePostmasterPid(dataDir)).toBeNull();
      },
      270_000, // 240 s + 1 stop x Q
    );
  }

  it.skipIf(!setup.ok)(
    'a data folder holding files but no database: a named stop, and nothing in it deleted',
    async () => {
      const { dataDir, logDir } = newInstall();
      mkdirSync(join(dataDir, 'global'), { recursive: true });
      writeFileSync(join(dataDir, 'notes.txt'), 'somebody else’s file');
      await expect(startOnce(dataDir, logDir)).rejects.toThrow(
        new RegExp(
          `EMBEDDED_POSTGRES_DATA_DIR_UNFINISHED: ${dataDir.replace(/\\/g, '\\\\')} holds files but no database`,
        ),
      );
      expect(readFileSync(join(dataDir, 'notes.txt'), 'utf-8')).toBe('somebody else’s file');
      expect(readdirSync(dataDir).sort()).toEqual(['global', 'notes.txt']);
      expect(besideData(dataDir)).toEqual(['pg-data']);
    },
    120_000,
  );

  it.skipIf(!setup.ok)(
    'an empty data folder is where the database is created',
    async () => {
      const { dataDir, logDir } = newInstall();
      mkdirSync(dataDir);
      await startOnce(dataDir, logDir);
      expect(existsSync(join(dataDir, 'PG_VERSION'))).toBe(true);
      expect(besideData(dataDir)).toEqual(['pg-data']);
    },
    270_000, // 240 s + 1 stop x Q
  );
});
