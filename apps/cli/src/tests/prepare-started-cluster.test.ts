// What a start does on its cluster once pg_ctl has returned, when a stop is
// asked on the way (`prepareStartedCluster`): no later step is launched, the
// one stop goes out once and its state rides on the error, and a step that
// failed because of that stop says nothing of its own. Sessions are injected:
// no cluster.
import { describe, expect, it } from 'vitest';
import {
  databaseStateOf,
  prepareStartedCluster,
  type RoleSession,
  type StopResult,
} from '../lib/postgres.ts';

const STOPPED: StopResult = { state: 'stopped', pid: 4242 };

/** Sessions that record what they are asked, in order, as `connect:<db>` or the SQL. */
function world(opts: { askStopAfter?: number; failVector?: boolean } = {}) {
  const steps: string[] = [];
  let asked = opts.askStopAfter === 0;
  let stops = 0;
  const warnings: string[] = [];
  const record = (step: string): void => {
    steps.push(step);
    if (opts.askStopAfter !== undefined && steps.length >= opts.askStopAfter) asked = true;
  };
  const session = (_password: string, database: string): RoleSession => ({
    connect: async () => record(`connect:${database}`),
    query: async (sql: string) => {
      record(sql);
      if (opts.failVector === true && sql.includes('vector')) throw new Error('connection ended');
    },
    end: async () => {},
  });
  return {
    steps,
    warnings,
    stops: () => stops,
    run: () =>
      prepareStartedCluster({
        password: 'the-install-password',
        session,
        stopAsked: () => asked,
        stopStarted: async () => {
          stops += 1;
          return STOPPED;
        },
        warn: (text) => warnings.push(text),
      }),
  };
}

// The three steps, as session calls: the role's login; the database's
// session and CREATE DATABASE; pgvector's session and CREATE EXTENSION. A step
// in flight is not interrupted: it ends with its last call.
const STEP_ENDS = [1, 3, 5];
const ALL_STEPS = [
  'connect:postgres',
  'connect:postgres',
  'CREATE DATABASE "nodalai"',
  'connect:nodalai',
  'CREATE EXTENSION IF NOT EXISTS vector',
];

describe('prepareStartedCluster @cap:installer-et-demarrer/moteur', () => {
  it('without a stop: every step, in order, the role kept, pgvector on', async () => {
    const w = world();
    await expect(w.run()).resolves.toEqual({ passwordReplaced: false, vectorAvailable: true });
    expect(w.steps).toEqual(ALL_STEPS);
    expect(w.stops()).toBe(0);
    expect(w.warnings).toEqual([]);
  });

  it('without a stop, a pgvector that fails is said', async () => {
    const w = world({ failVector: true });
    await expect(w.run()).resolves.toEqual({ passwordReplaced: false, vectorAvailable: false });
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toContain('pgvector extension not available');
  });

  it('a stop asked at any point: no later step is launched, one stop, its state on the error', async () => {
    for (let after = 0; after <= ALL_STEPS.length; after++) {
      const w = world({ askStopAfter: after });
      const err = await w.run().then(
        () => null,
        (e: unknown) => e,
      );
      expect(String(err), `stop asked after call ${after}`).toContain(
        'EMBEDDED_POSTGRES_START_STOPPED',
      );
      expect(databaseStateOf(err)).toEqual(STOPPED);
      expect(w.stops(), `stop asked after call ${after}`).toBe(1);
      const stepEnd = after === 0 ? 0 : STEP_ENDS.find((end) => end >= after)!;
      expect(w.steps, `stop asked after call ${after}`).toEqual(ALL_STEPS.slice(0, stepEnd));
      expect(w.warnings).toEqual([]);
    }
  });

  it('pgvector failing because the stop came during it: no warning, the stop is said', async () => {
    const w = world({ askStopAfter: ALL_STEPS.length, failVector: true });
    const err = await w.run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(err)).toContain('EMBEDDED_POSTGRES_START_STOPPED');
    expect(w.warnings).toEqual([]);
    expect(w.stops()).toBe(1);
  });
});
