// loopback.test.ts — `up`'s half of "Nodal holds both loopback addresses of the
// ports it serves": which twins it asks the runner for, what it reads at their
// addresses before starting, and what a person is told.

import { createServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { probeLoopbackAddress } from '@nodal-agents/shared/loopback-twin';
import {
  installLoopbackTwins,
  loopbackTwinsEnv,
  loopbackVerdict,
  readLoopbackTwins,
  type TwinReading,
} from '../lib/loopback.ts';

const V6 = (await probeLoopbackAddress('::1', 0)).state === 'free';
const skipped = V6 ? '' : ' [SKIPPED: this machine has no IPv6 loopback, nobody can listen on ::1]';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const PORTS = { web: 4300, runner: 4301, postgres: 4302 };

describe('the twins `up` asks for @cap:installer-et-demarrer/moteur', () => {
  for (const bind of ['loopback', 'lan'] as const) {
    it(`${bind}: the dashboard and the runner, on ::1, relayed to 127.0.0.1; not Postgres`, () => {
      expect(installLoopbackTwins({ bind, ports: PORTS })).toEqual([
        { service: 'web', spec: { port: 4300, listen: '::1', target: '127.0.0.1' } },
        { service: 'runner', spec: { port: 4301, listen: '::1', target: '127.0.0.1' } },
      ]);
      expect(JSON.parse(loopbackTwinsEnv({ bind, ports: PORTS }))).toEqual([
        { port: 4300, listen: '::1', target: '127.0.0.1' },
        { port: 4301, listen: '::1', target: '127.0.0.1' },
      ]);
    });
  }
});

function reading(
  service: 'web' | 'runner',
  state: TwinReading['state'],
  heldBy: number | null = null,
): TwinReading {
  const port = PORTS[service];
  return { service, spec: { port, listen: '::1', target: '127.0.0.1' }, state, heldBy };
}

describe('what `up` does with the twin addresses @cap:installer-et-demarrer/moteur', () => {
  it('free on both ports: start, nothing to say', () => {
    expect(
      loopbackVerdict(
        [reading('web', { state: 'free' }), reading('runner', { state: 'free' })],
        'cfg',
      ),
    ).toEqual({ refusal: null, notice: null });
  });

  it('held by another program: refuse, naming the address, the pid when measured, and what to do', () => {
    const { refusal } = loopbackVerdict(
      [reading('web', { state: 'in_use' }, 4242), reading('runner', { state: 'free' })],
      '/home/x/.nodalai/config.json',
    );
    expect(refusal).not.toBeNull();
    expect(refusal).toContain(
      "[::1]:4300, the other loopback address of the dashboard's port, is held by pid 4242",
    );
    expect(refusal).toContain('by the name localhost');
    expect(refusal).toContain('will not');
    expect(refusal).toContain('`nodal-agents down`');
    expect(refusal).toContain('change the port (4300) in /home/x/.nodalai/config.json');
    expect(refusal).not.toContain('runner');
  });

  it('held with no pid measured (Linux, macOS): "another program", never an invented pid', () => {
    const { refusal } = loopbackVerdict(
      [reading('web', { state: 'free' }), reading('runner', { state: 'in_use' })],
      'cfg',
    );
    expect(refusal).toContain(
      "[::1]:4301, the other loopback address of the runner's port, is held by another program",
    );
    expect(refusal).not.toMatch(/pid/);
  });

  it('no IPv6 loopback: start, and say so once', () => {
    const absent = { state: 'absent', code: 'EADDRNOTAVAIL' } as const;
    const v = loopbackVerdict([reading('web', absent), reading('runner', absent)], 'cfg');
    expect(v.refusal).toBeNull();
    expect(v.notice).toBe(
      'IPv6 loopback absent on this machine (EADDRNOTAVAIL): nobody can listen on ::1, so Nodal-Agents holds 127.0.0.1 only.',
    );
  });

  it('refused for another reason (a reserved port): no refusal here, the rotation moves the port', () => {
    const v = loopbackVerdict(
      [
        reading('web', { state: 'unavailable', code: 'EACCES' }),
        reading('runner', { state: 'free' }),
      ],
      'cfg',
    );
    expect(v).toEqual({ refusal: null, notice: null });
  });

  it.skipIf(!V6)(
    `on a real socket: another program on [::1] at the dashboard's port is found and refused${skipped}`,
    async () => {
      const squatter = createServer();
      const port = await new Promise<number>((r) =>
        squatter.listen({ host: '::1', port: 0, ipv6Only: true }, () =>
          r((squatter.address() as AddressInfo).port),
        ),
      );
      cleanups.push(() => new Promise<void>((r) => squatter.close(() => r())));
      const readings = await readLoopbackTwins(
        { bind: 'loopback', ports: { web: port, runner: port + 1, postgres: port + 2 } },
        { holderOf: async () => 777 },
      );
      expect(readings[0]).toMatchObject({
        service: 'web',
        state: { state: 'in_use' },
        heldBy: 777,
      });
      expect(loopbackVerdict(readings, 'cfg').refusal).toContain(`[::1]:${port}`);
    },
  );
});
