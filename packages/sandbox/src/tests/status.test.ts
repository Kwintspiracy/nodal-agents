// status.test.ts — le statut du bac à sable : sondé une fois, journalisé une
// fois, toujours avec un code et une raison quand il manque.

import { describe, it, expect } from 'vitest';
import { createSandbox, getSandboxStatus, SANDBOX_PROBE_DEADLINE_MS } from '../status';
import type { SandboxBackend, SandboxStatus } from '../types';

describe('createSandbox', () => {
  it('sans backend pour le système : indisponible, SANDBOX_NOT_IMPLEMENTED, la plateforme dans la raison', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const sandbox = createSandbox(null, {
      platform: 'darwin',
      log: (code, fields) => logged.push({ code, fields }),
    });
    expect(await sandbox.status()).toEqual({
      state: 'unavailable',
      code: 'SANDBOX_NOT_IMPLEMENTED',
      reason: 'no sandbox backend for platform darwin yet',
    });
    await sandbox.status();
    expect(logged).toEqual([
      {
        code: 'SANDBOX_UNAVAILABLE',
        fields: {
          code: 'SANDBOX_NOT_IMPLEMENTED',
          reason: 'no sandbox backend for platform darwin yet',
          platform: 'darwin',
        },
      },
    ]);
  });

  it('un backend est sondé UNE fois, même sous des appels concurrents', async () => {
    let probes = 0;
    const backend: SandboxBackend = {
      probe: async () => {
        probes++;
        await new Promise((r) => setTimeout(r, 20));
        return { state: 'available', backend: 'fake' };
      },
      release: () => Promise.resolve(),
      openContainer: async () => {
        throw new Error('not used');
      },
    };
    const codes: string[] = [];
    const sandbox = createSandbox(backend, { log: (code) => codes.push(code) });
    const all = await Promise.all([sandbox.status(), sandbox.status(), sandbox.status()]);
    expect(all).toEqual([
      { state: 'available', backend: 'fake' },
      { state: 'available', backend: 'fake' },
      { state: 'available', backend: 'fake' },
    ]);
    expect(probes).toBe(1);
    expect(codes).toEqual(['SANDBOX_ACTIVE']);
  });

  it('a weakness among the limits is said in the log on a line of its own, SANDBOX_WEAKENED, the limits of operation are not (#1243)', async () => {
    const limits = [
      'SANDBOX_EGRESS_UNVERIFIED: the check did not measure the filter (exit 7: ENETUNREACH)',
      'SANDBOX_NODAL_SECRETS_READABLE: a command in the container read x',
      'SANDBOX_NETWORK_LOCAL_OPEN: this machine is open',
      'SANDBOX_NETWORK_SERVER_SAME_JOB: a server is reached by its own job only',
    ];
    const backend: SandboxBackend = {
      probe: async () => ({ state: 'available', backend: 'fake', limits }),
      release: () => Promise.resolve(),
      openContainer: async () => {
        throw new Error('not used');
      },
    };
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    await createSandbox(backend, { log: (code, fields) => logged.push({ code, fields }) }).status();
    expect(logged).toEqual([
      { code: 'SANDBOX_ACTIVE', fields: { backend: 'fake', limits } },
      { code: 'SANDBOX_WEAKENED', fields: { weaknesses: limits.slice(0, 2) } },
    ]);
  });

  it('limits of operation only: SANDBOX_ACTIVE alone', async () => {
    const backend: SandboxBackend = {
      probe: async () => ({
        state: 'available',
        backend: 'fake',
        limits: ['SANDBOX_NETWORK_SERVER_UNVERIFIED: not measured'],
      }),
      release: () => Promise.resolve(),
      openContainer: async () => {
        throw new Error('not used');
      },
    };
    const codes: string[] = [];
    await createSandbox(backend, { log: (code) => codes.push(code) }).status();
    expect(codes).toEqual(['SANDBOX_ACTIVE']);
  });
});

describe('createSandbox — one end-to-end deadline, set where the state is made (#1243)', () => {
  const never: SandboxBackend['openContainer'] = async () => {
    throw new Error('not used');
  };

  it('a probe that never ends: SANDBOX_PROBE_TIMEOUT at the deadline; its late end is logged and changes nothing', async () => {
    let finish: (s: SandboxStatus) => void = () => undefined;
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    const sandbox = createSandbox(
      {
        probe: () => new Promise<SandboxStatus>((r) => (finish = r)),
        release: () => Promise.resolve(),
        openContainer: never,
      },
      { log: (code, fields) => logged.push({ code, fields }), deadlineMs: 50, platform: 'win32' },
    );
    const timedOut = {
      state: 'unavailable',
      code: 'SANDBOX_PROBE_TIMEOUT',
      reason: 'the sandbox probe did not finish within 0.05 s',
    };
    expect(await sandbox.status()).toEqual(timedOut);
    finish({ state: 'available', backend: 'fake' });
    await new Promise((r) => setTimeout(r, 20));
    expect(await sandbox.status()).toEqual(timedOut);
    expect(logged).toEqual([
      {
        code: 'SANDBOX_UNAVAILABLE',
        fields: { code: timedOut.code, reason: timedOut.reason, platform: 'win32' },
      },
      { code: 'SANDBOX_PROBE_LATE', fields: { state: 'available' } },
    ]);
  });

  it('a probe that ends in time is not cut, and nothing is logged as late', async () => {
    const logged: string[] = [];
    const sandbox = createSandbox(
      {
        probe: () =>
          new Promise((r) => setTimeout(() => r({ state: 'available', backend: 'fake' }), 10)),
        release: () => Promise.resolve(),
        openContainer: never,
      },
      { log: (code) => logged.push(code), deadlineMs: 2_000 },
    );
    expect(await sandbox.status()).toEqual({ state: 'available', backend: 'fake' });
    await new Promise((r) => setTimeout(r, 30));
    expect(logged).toEqual(['SANDBOX_ACTIVE']);
  });

  it('a probe that rejects: a named state, read again without probing again; never a kept rejection', async () => {
    let probes = 0;
    const sandbox = createSandbox(
      {
        probe: () => {
          probes++;
          return Promise.reject(new Error('boom'));
        },
        release: () => Promise.resolve(),
        openContainer: never,
      },
      { log: () => undefined },
    );
    const named = {
      state: 'unavailable',
      code: 'SANDBOX_SELF_TEST_FAILED',
      reason: 'the sandbox probe failed: boom',
    };
    await expect(sandbox.status()).resolves.toEqual(named);
    await expect(sandbox.status()).resolves.toEqual(named);
    expect(probes).toBe(1);
  });

  it('the default deadline is 30 s', () => {
    expect(SANDBOX_PROBE_DEADLINE_MS).toBe(30_000);
  });
});

describe('createSandbox — a limit code the table does not know is a weakness, and the log names it (#1243)', () => {
  it('SANDBOX_WEAKENED carries it, with `unclassified`', async () => {
    const limits = ['SANDBOX_SOMETHING_NEW: x', 'SANDBOX_NETWORK_LOCAL_OPEN: y'];
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    await createSandbox(
      {
        probe: async () => ({ state: 'available', backend: 'fake', limits }),
        release: () => Promise.resolve(),
        openContainer: async () => {
          throw new Error('not used');
        },
      },
      { log: (code, fields) => logged.push({ code, fields }) },
    ).status();
    expect(logged).toEqual([
      { code: 'SANDBOX_ACTIVE', fields: { backend: 'fake', limits } },
      {
        code: 'SANDBOX_WEAKENED',
        fields: {
          weaknesses: ['SANDBOX_SOMETHING_NEW: x'],
          unclassified: ['SANDBOX_SOMETHING_NEW'],
        },
      },
    ]);
  });
});

describe('getSandboxStatus — le statut de CE processus', () => {
  it.runIf(process.platform !== 'win32')(
    'macOS / Linux : indisponible tant que leur backend n’existe pas, et la raison le dit',
    async () => {
      expect(await getSandboxStatus()).toEqual({
        state: 'unavailable',
        code: 'SANDBOX_NOT_IMPLEMENTED',
        reason: `no sandbox backend for platform ${process.platform} yet`,
      });
    },
  );
});

describe('createSandbox — an unavailable state, whatever its code, makes the backend release what it holds (#1243) @cap:executer-une-commande/moteur', () => {
  const never: SandboxBackend['openContainer'] = async () => {
    throw new Error('not used');
  };
  const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it.each([
    [
      'a probe that says unavailable',
      (): Promise<SandboxStatus> =>
        Promise.resolve({
          state: 'unavailable',
          code: 'SANDBOX_PROXY_UNREACHABLE',
          reason: 'not reachable',
        }),
      'SANDBOX_PROXY_UNREACHABLE',
    ],
    [
      'a probe that rejects',
      (): Promise<SandboxStatus> => Promise.reject(new Error('boom')),
      'SANDBOX_SELF_TEST_FAILED',
    ],
    [
      'a probe past its deadline',
      (): Promise<SandboxStatus> => new Promise<SandboxStatus>(() => undefined),
      'SANDBOX_PROBE_TIMEOUT',
    ],
  ] as const)(
    '%s: released once, with the sandbox log, after the probe signal is aborted; the state does not wait for the release',
    async (_, answer, code) => {
      const logged: string[] = [];
      const log = (c: string): void => void logged.push(c);
      let probeSignal: AbortSignal | undefined;
      const releases: { signalAborted: boolean | undefined; sameLog: boolean }[] = [];
      const sandbox = createSandbox(
        {
          probe: (signal) => {
            probeSignal = signal;
            return answer();
          },
          release: (l) => {
            releases.push({ signalAborted: probeSignal?.aborted, sameLog: l === log });
            // A release that never ends: the state must not wait for it.
            return new Promise<void>(() => undefined);
          },
          openContainer: never,
        },
        { log, deadlineMs: 50 },
      );
      expect(await sandbox.status()).toMatchObject({ state: 'unavailable', code });
      expect(await sandbox.status()).toMatchObject({ state: 'unavailable', code });
      await tick(20);
      expect(releases).toEqual([
        { signalAborted: code === 'SANDBOX_PROBE_TIMEOUT', sameLog: true },
      ]);
      expect(logged).toEqual(['SANDBOX_UNAVAILABLE']);
    },
  );

  it('an available sandbox releases nothing', async () => {
    let released = 0;
    const status = await createSandbox(
      {
        probe: () => Promise.resolve({ state: 'available', backend: 'fake' }),
        release: () => {
          released++;
          return Promise.resolve();
        },
        openContainer: never,
      },
      { log: () => undefined },
    ).status();
    expect(status).toEqual({ state: 'available', backend: 'fake' });
    await tick(10);
    expect(released).toBe(0);
  });

  it('a release that rejects is said, never swallowed: SANDBOX_RELEASE_FAILED', async () => {
    const logged: { code: string; fields: Record<string, unknown> }[] = [];
    await createSandbox(
      {
        probe: () => Promise.reject(new Error('boom')),
        release: () => Promise.reject(new Error('the broker handle is gone')),
        openContainer: never,
      },
      { log: (code, fields) => logged.push({ code, fields }), platform: 'win32' },
    ).status();
    await tick(10);
    expect(logged.map((l) => l.code)).toEqual(['SANDBOX_UNAVAILABLE', 'SANDBOX_RELEASE_FAILED']);
    expect(logged[1]!.fields).toEqual({
      remaining: ['the release itself: the broker handle is gone'],
    });
  });
});
