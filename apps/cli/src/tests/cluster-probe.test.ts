import { describe, expect, it } from 'vitest';
import {
  decideClusterProbe,
  probeCluster,
  type ClusterProbeDeps,
  type ClusterProbeOutcome,
} from './cluster-probe.ts';
import type { StopResult } from '../lib/postgres.ts';

/** A cluster double: its state is what the test reads, never a count of calls. */
interface FakeCluster {
  state: 'running' | 'stopped';
  stop: () => Promise<StopResult>;
}

/** A machine double: what it started, and where each step fails. */
function machine(fail: { pgCtl?: true; start?: true; register?: true; stop?: true } = {}) {
  const clusters: FakeCluster[] = [];
  const registered: Array<{ port: number; pgCtl: string | null }> = [];
  const deps: ClusterProbeDeps<FakeCluster> = {
    resolvePgCtl: async () => {
      if (fail.pgCtl) throw new Error('embedded binaries not found');
      return '/bin/pg_ctl';
    },
    underStartLock: (fn) => fn(),
    pickPort: async () => 25461,
    start: async () => {
      if (fail.start) throw new Error('Postgres init+start failed: the postmaster exited');
      const cluster: FakeCluster = {
        state: 'running',
        stop: async () => {
          if (fail.stop) return { state: 'still-running', pid: 4242, budgetMs: 60_000 };
          cluster.state = 'stopped';
          return { state: 'stopped', pid: 4242 };
        },
      };
      clusters.push(cluster);
      return cluster;
    },
    register: (entry) => {
      if (fail.register) throw new Error('cannot write the cluster registry');
      registered.push(entry);
    },
  };
  return { deps, clusters, registered };
}

function shape(outcome: ClusterProbeOutcome<FakeCluster>) {
  return 'handle' in outcome ? { handle: outcome.handle.state } : outcome;
}

describe('the real-cluster probe never loses the cluster it started', () => {
  it('a start that succeeds: the cluster is handed over, running and registered', async () => {
    const m = machine();
    const outcome = await probeCluster(m.deps, '/tmp/probe');
    expect({
      outcome: shape(outcome),
      clusters: m.clusters.map((c) => c.state),
      registered: m.registered,
    }).toEqual({
      outcome: { handle: 'running' },
      clusters: ['running'],
      registered: [{ port: 25461, pgCtl: '/bin/pg_ctl' }],
    });
  });

  it('the registration throws after a successful start: that cluster is stopped, and the reason is the answer', async () => {
    const m = machine({ register: true });
    const outcome = await probeCluster(m.deps, '/tmp/probe');
    expect({ outcome: shape(outcome), clusters: m.clusters.map((c) => c.state) }).toEqual({
      outcome: { reason: 'cannot write the cluster registry' },
      clusters: ['stopped'],
    });
  });

  it('pg_ctl cannot be resolved: nothing is started', async () => {
    const m = machine({ pgCtl: true });
    const outcome = await probeCluster(m.deps, '/tmp/probe');
    expect({ outcome: shape(outcome), clusters: m.clusters.length }).toEqual({
      outcome: { reason: 'embedded binaries not found' },
      clusters: 0,
    });
  });

  it('the start fails: the reason the start gave, nothing left running', async () => {
    const m = machine({ start: true });
    const outcome = await probeCluster(m.deps, '/tmp/probe');
    expect({ outcome: shape(outcome), clusters: m.clusters.length }).toEqual({
      outcome: { reason: 'Postgres init+start failed: the postmaster exited' },
      clusters: 0,
    });
  });

  it('a started cluster that then cannot be stopped is not an answer: it throws, naming its folder', async () => {
    const m = machine({ register: true, stop: true });
    await expect(probeCluster(m.deps, '/tmp/probe')).rejects.toThrow(
      'the probe started a cluster, then failed (cannot write the cluster registry), and could not stop it (The database (pid 4242) is still running 60 s after it was asked to stop; `nodal-agents down` stops it.): a postmaster may still be running against /tmp/probe',
    );
  });
});

describe('what a file does with the probe, where a real cluster is required and elsewhere', () => {
  const started: ClusterProbeOutcome<string> = { handle: 'cluster' };
  const failed: ClusterProbeOutcome<string> = {
    reason: 'Postgres init+start failed: the postmaster exited during startup',
  };

  it('started: handed over, required or not', () => {
    expect([decideClusterProbe(started, true), decideClusterProbe(started, false)]).toEqual([
      { available: true, handle: 'cluster' },
      { available: true, handle: 'cluster' },
    ]);
  });

  it('not started and not required: a skip, with the reason the start gave', () => {
    expect(decideClusterProbe(failed, false)).toEqual({
      available: false,
      reason: 'Postgres init+start failed: the postmaster exited during startup',
    });
  });

  it('not started where it is required: an error with that reason, never a skip', () => {
    expect(() => decideClusterProbe(failed, true)).toThrow(
      'NODAL_REAL_POSTGRES=1: this machine must start a real cluster, and it did not: Postgres init+start failed: the postmaster exited during startup',
    );
  });
});
