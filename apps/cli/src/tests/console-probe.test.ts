// console-probe.test.ts — the console probe reads its trees by the product's
// one parentage rule (#844), on every system: the probe itself runs only in
// the Windows job that declares it, and a walk by parent pid alone would there
// count the consoles of processes an earlier holder of a number created.

import { describe, expect, it } from 'vitest';
import { childrenOf, consolesUnder, treeOf, type Proc, type Reading } from './console-probe.ts';

// Creation instants as .NET ticks, the form the probe reads.
const T_STRANGER = '638400000000000000';
const T_SERVICE = '638500000000000000';
const T_WORKER = '638500000000100000';

const SERVICE = 4100;
const procs: Proc[] = [
  // csrss, created by an earlier holder of 4100 long before the service.
  { pid: 600, ppid: SERVICE, startedAt: T_STRANGER, name: 'csrss.exe' },
  { pid: 601, ppid: 600, startedAt: T_STRANGER, name: 'conhost.exe' },
  { pid: SERVICE, ppid: 1, startedAt: T_SERVICE, name: 'node.exe' },
  { pid: 4200, ppid: SERVICE, startedAt: T_WORKER, name: 'ping.exe' },
  { pid: 4201, ppid: 4200, startedAt: T_WORKER, name: 'conhost.exe' },
];

const reading = (p: Proc[]): Reading => ({ procs: p, windows: [], sessionId: 1 });

describe('the console probe walks by the parentage rule (#844) @cap:installer-et-demarrer/moteur', () => {
  it('treeOf keeps what the service created and leaves what an earlier holder of its number created', () => {
    expect([...treeOf(procs, SERVICE)].sort((a, b) => a - b)).toEqual([SERVICE, 4200, 4201]);
  });

  it('childrenOf names only the processes the parent itself created', () => {
    expect(childrenOf(procs, SERVICE).map((p) => p.pid)).toEqual([4200]);
  });

  it('consolesUnder counts the console of a worker, not the console of a stranger', () => {
    const seen = consolesUnder(reading([]), reading(procs), SERVICE);
    expect(seen.consoles).toEqual(['conhost.exe (pid 4201) for ping.exe (pid 4200)']);
  });

  it('a row without a creation instant is not walked', () => {
    const undated = procs.map((p) => (p.pid === 4200 ? { ...p, startedAt: '' } : p));
    expect([...treeOf(undated, SERVICE)]).toEqual([SERVICE]);
  });
});
