// process-state.test.ts — the one reading of "is this process still running"
// (#1263): every row of its table on every platform through injected probes,
// then the real OS, a real zombie included where Linux makes one.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { processNotGone, processState, type ProcessStateProbes } from '../process-state';

const errno = (code: string): Error => Object.assign(new Error(code), { code });

/** Probes where kill answers `kill` and /proc answers `stat`; an unasked /proc throws loudly. */
function probes(
  platform: NodeJS.Platform,
  kill: 'ok' | string,
  stat?: string | Error,
): ProcessStateProbes & { statAsked: () => number } {
  let asked = 0;
  return {
    platform,
    signalZero: () => {
      if (kill !== 'ok') throw errno(kill);
    },
    readStat: () => {
      asked += 1;
      if (stat === undefined) throw new Error('/proc read where it must not be');
      if (stat instanceof Error) throw stat;
      return stat;
    },
    statAsked: () => asked,
  };
}

const line = (state: string, comm = 'postgres'): string =>
  `4242 (${comm}) ${state} 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 100`;

describe('processState: the table @cap:installer-et-demarrer/moteur', () => {
  const rows: ReadonlyArray<{
    name: string;
    p: ReturnType<typeof probes>;
    want: string;
    statRead: number;
  }> = [
    { name: 'linux, ESRCH', p: probes('linux', 'ESRCH'), want: 'gone', statRead: 0 },
    { name: 'linux, sleeping', p: probes('linux', 'ok', line('S')), want: 'running', statRead: 1 },
    { name: 'linux, running', p: probes('linux', 'ok', line('R')), want: 'running', statRead: 1 },
    {
      name: 'linux, stopped (T)',
      p: probes('linux', 'ok', line('T')),
      want: 'running',
      statRead: 1,
    },
    { name: 'linux, zombie', p: probes('linux', 'ok', line('Z')), want: 'gone', statRead: 1 },
    { name: 'linux, dead (X)', p: probes('linux', 'ok', line('X')), want: 'gone', statRead: 1 },
    {
      name: 'linux, another account, zombie',
      p: probes('linux', 'EPERM', line('Z')),
      want: 'gone',
      statRead: 1,
    },
    {
      name: 'linux, another account, running',
      p: probes('linux', 'EPERM', line('S')),
      want: 'running',
      statRead: 1,
    },
    {
      name: 'linux, a name with ") Z (" in it, running',
      p: probes('linux', 'ok', line('S', 'a) Z (b')),
      want: 'running',
      statRead: 1,
    },
    {
      name: 'linux, a name with ") S (" in it, zombie',
      p: probes('linux', 'ok', line('Z', 'a) S (b')),
      want: 'gone',
      statRead: 1,
    },
    { name: 'win32, exists', p: probes('win32', 'ok'), want: 'running', statRead: 0 },
    { name: 'win32, EPERM', p: probes('win32', 'EPERM'), want: 'running', statRead: 0 },
    { name: 'win32, ESRCH', p: probes('win32', 'ESRCH'), want: 'gone', statRead: 0 },
    { name: 'darwin, exists', p: probes('darwin', 'ok'), want: 'running', statRead: 0 },
    { name: 'darwin, ESRCH', p: probes('darwin', 'ESRCH'), want: 'gone', statRead: 0 },
  ];
  for (const r of rows) {
    it(`${r.name}: ${r.want}`, () => {
      expect(processState(4242, r.p)).toEqual({ state: r.want });
      expect(r.p.statAsked()).toBe(r.statRead);
    });
  }

  // Never `gone` for a reading that established nothing, and the reason said.
  const unknowns: ReadonlyArray<{ name: string; p: ReturnType<typeof probes>; reason: string }> = [
    { name: 'linux, kill EINVAL', p: probes('linux', 'EINVAL'), reason: 'kill(4242, 0): EINVAL' },
    { name: 'win32, kill EINVAL', p: probes('win32', 'EINVAL'), reason: 'kill(4242, 0): EINVAL' },
    {
      name: 'linux, /proc unreadable',
      p: probes('linux', 'ok', errno('EACCES')),
      reason: '/proc/4242/stat: EACCES',
    },
    {
      name: 'linux, another account, /proc hidden',
      p: probes('linux', 'EPERM', errno('ENOENT')),
      reason: '/proc/4242/stat: ENOENT',
    },
    {
      name: 'linux, /proc without a state',
      p: probes('linux', 'ok', 'garbage'),
      reason: '/proc/4242/stat: no state in "garbage"',
    },
  ];
  for (const u of unknowns) {
    it(`${u.name}: unknown, with its reason, and not gone`, () => {
      expect(processState(4242, u.p)).toEqual({ state: 'unknown', reason: u.reason });
      expect(processNotGone(4242, u.p)).toBe(true);
    });
  }

  it('processNotGone: false only for gone', () => {
    expect(processNotGone(4242, probes('linux', 'ok', line('Z')))).toBe(false);
    expect(processNotGone(4242, probes('linux', 'ESRCH'))).toBe(false);
    expect(processNotGone(4242, probes('linux', 'ok', line('S')))).toBe(true);
    expect(processNotGone(4242, probes('win32', 'EPERM'))).toBe(true);
  });

  it('a number that names no single process is refused, before kill is asked', () => {
    let asked = 0;
    const p: ProcessStateProbes = {
      platform: 'linux',
      signalZero: () => {
        asked += 1;
      },
      readStat: () => line('S'),
    };
    for (const bad of [0, -1, -4242, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => processState(bad, p)).toThrow(`not a process id: ${String(bad)}`);
    }
    expect(asked).toBe(0);
  });
});

describe('processState: the real OS @cap:installer-et-demarrer/moteur', () => {
  it('this process is running', () => {
    expect(processState(process.pid)).toEqual({ state: 'running' });
  });

  it('a process that has ended and been reaped is gone', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const pid = child.pid;
    if (pid === undefined) throw new Error('the child was not started');
    await new Promise<void>((done) => child.on('exit', () => done()));
    // Node reaps its own children: the number is free once `exit` is seen.
    expect(processState(pid)).toEqual({ state: 'gone' });
  });

  // A zombie needs a parent that does not reap: `sh` starts `sleep 0.1` in the
  // background, prints its pid, and becomes `sleep 30` (same pid), which never
  // waits for it. Linux only: elsewhere there is no /proc to read the kernel's
  // state from, and the reading answers kill's (see the header), so a zombie
  // reads as running on macOS; on Windows an exited process reads as gone.
  it.runIf(process.platform === 'linux')(
    'linux: a child its parent never reaps is gone, its parent running; kill(pid, 0) succeeds on both',
    async () => {
      const parent = spawn('sh', ['-c', 'sleep 0.1 & echo $!; exec sleep 30'], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      try {
        const zombie = await new Promise<number>((done, fail) => {
          parent.stdout.once('data', (b: Buffer) => done(Number(String(b).trim())));
          parent.once('error', fail);
        });
        // The kernel's own word, read here without the function under test.
        const kernelState = (): string => {
          const stat = readFileSync(`/proc/${zombie}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        };
        const deadline = Date.now() + 10_000;
        while (kernelState() !== 'Z' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(kernelState()).toBe('Z');
        // What the old reading asked, kill(pid, 0), says both are there.
        expect(() => process.kill(zombie, 0)).not.toThrow();
        expect(() => process.kill(parent.pid!, 0)).not.toThrow();
        expect(processState(zombie)).toEqual({ state: 'gone' });
        expect(processNotGone(zombie)).toBe(false);
        expect(processState(parent.pid!)).toEqual({ state: 'running' });
      } finally {
        parent.kill('SIGKILL');
      }
    },
  );
});
