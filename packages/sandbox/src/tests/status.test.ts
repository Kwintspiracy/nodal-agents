// status.test.ts — le statut du bac à sable : sondé une fois, journalisé une
// fois, toujours avec un code et une raison quand il manque.

import { describe, it, expect } from 'vitest';
import { createSandbox, getSandboxStatus } from '../status';
import type { SandboxBackend } from '../types';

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
      openContainer: async () => {
        throw new Error('not used');
      },
    };
    const codes: string[] = [];
    await createSandbox(backend, { log: (code) => codes.push(code) }).status();
    expect(codes).toEqual(['SANDBOX_ACTIVE']);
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
