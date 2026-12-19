// loopback.test.ts — `ipv6LoopbackNotice`, the line `up` prints about the other
// loopback address: a machine without an IPv6 loopback is said, and nothing is
// said otherwise. Its call in `up` is not run here.

import { describe, expect, it } from 'vitest';
import type { LoopbackAddressState } from '@nodal-agents/shared/loopback-twin';
import { ipv6LoopbackNotice } from '../lib/loopback.ts';

const answering =
  (state: LoopbackAddressState) =>
  async (address: string, port: number): Promise<LoopbackAddressState> => {
    expect([address, port]).toEqual(['::1', 0]);
    return state;
  };

describe('ipv6LoopbackNotice: what is said about the IPv6 loopback @cap:installer-et-demarrer/moteur', () => {
  it('no IPv6 loopback: one line, with the code the system gave', async () => {
    expect(await ipv6LoopbackNotice(answering({ state: 'absent', code: 'EADDRNOTAVAIL' }))).toBe(
      'IPv6 loopback absent on this machine (EADDRNOTAVAIL): nobody can listen on ::1, so Nodal-Agents holds 127.0.0.1 only.',
    );
  });

  it('an IPv6 loopback, whatever it answers: nothing to say here', async () => {
    for (const state of [
      { state: 'free' },
      { state: 'in_use' },
      { state: 'unavailable', code: 'EACCES' },
    ] as const) {
      expect(await ipv6LoopbackNotice(answering(state))).toBeNull();
    }
  });
});
