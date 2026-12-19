// pid-liveness.test.ts — regression for the orphan-Postgres cleanup fix.
// Before this, `up` would rotate the Postgres port while an orphan postmaster
// was still alive holding the SHM segment (keyed to the data dir, not the
// port), so the rotated start died with the misleading FATAL "pre-existing
// shared memory block is still in use". The fix verifies the orphan PID is
// actually dead (or aborts loudly). These primitives back that verification.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { isPidRunning } from '../lib/postgres.ts';
import { isPidAlive, waitForPidDead } from '../lib/processes.ts';

// A PID that is essentially guaranteed not to exist. PIDs this high aren't
// allocated on Windows or Linux in practice, so kill(pid, 0) throws ESRCH.
const DEAD_PID = 2_147_483_646;

describe('isPidAlive', () => {
  it('returns true for the current process', () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it('returns false for a non-existent PID', () => {
    expect(isPidAlive(DEAD_PID)).toBe(false);
  });
});

describe('waitForPidDead', () => {
  it('resolves true immediately when the PID is already dead', async () => {
    const start = Date.now();
    await expect(waitForPidDead(DEAD_PID, 5000)).resolves.toBe(true);
    // Should short-circuit on the first probe, well under the timeout.
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('resolves false after the timeout when the PID stays alive', async () => {
    // The current process never dies during the test — waitForPidDead must
    // poll until the (short) deadline and report it never died.
    await expect(waitForPidDead(process.pid, 500)).resolves.toBe(false);
  });
});

// Both probes of the CLI read a zombie (exited, never reaped) as over, through
// the shared reading (#1263). `sh` starts `sleep 0.1` in the background,
// prints its pid and becomes `sleep 30`, which never waits for it. Linux only:
// that is where the kernel's state is read (packages/shared/src/process-state.ts).
describe.runIf(process.platform === 'linux')(
  'a zombie, as the CLI probes read it (#1263) @cap:installer-et-demarrer/moteur',
  () => {
    it('isPidAlive and isPidRunning: false for the zombie, true for its parent; waitForPidDead sees it over', async () => {
      const parent = spawn('sh', ['-c', 'sleep 0.1 & echo $!; exec sleep 30'], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      try {
        const zombie = await new Promise<number>((done, fail) => {
          parent.stdout.once('data', (b: Buffer) => done(Number(String(b).trim())));
          parent.once('error', fail);
        });
        const kernelState = (): string => {
          const stat = readFileSync(`/proc/${zombie}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        };
        const deadline = Date.now() + 10_000;
        while (kernelState() !== 'Z' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(kernelState()).toBe('Z');
        expect(() => process.kill(zombie, 0)).not.toThrow();
        expect({
          zombie: [isPidAlive(zombie), isPidRunning(zombie)],
          parent: [isPidAlive(parent.pid!), isPidRunning(parent.pid!)],
        }).toEqual({ zombie: [false, false], parent: [true, true] });
        await expect(waitForPidDead(zombie, 1_000)).resolves.toBe(true);
      } finally {
        parent.kill('SIGKILL');
      }
    });
  },
);
