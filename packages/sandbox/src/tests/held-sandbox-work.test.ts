// held-sandbox-work.test.ts — a test file ends the way the runner stops: every
// job scope it opened is closed, every sandbox backend it opened is released by
// its own release, and what a release could not stop fails the file
// (held-sandbox-work.ts, setup-stop-sandbox-work.ts).

import { describe, expect, it } from 'vitest';
import { _stopSandboxWorkForTests, holdBackend } from '../held-sandbox-work';
import { jobProcessScope, openJobProcessScopeIds, openProcessScope } from '../job-scope';
import { createSandbox } from '../status';
import { mxcBackend } from '../windows-mxc';
import type { SandboxLog } from '../types';

describe('what a test file started through the sandbox is stopped at its end', () => {
  it('each held release runs once, then is no longer held', async () => {
    const calls: string[] = [];
    holdBackend(async () => {
      calls.push('a');
    });
    holdBackend(async () => {
      calls.push('b');
    });
    await _stopSandboxWorkForTests();
    expect(calls.sort()).toEqual(['a', 'b']);
    await _stopSandboxWorkForTests();
    expect(calls).toHaveLength(2);
  });

  it('an MXC backend is held from its creation: after the stop, it opens nothing', async () => {
    const backend = mxcBackend(() => Promise.reject(new Error('no SDK in this test')));
    await _stopSandboxWorkForTests();
    await expect(backend.openContainer([], {})).rejects.toMatchObject({
      code: 'SANDBOX_START_FAILED',
      message: expect.stringContaining('SANDBOX_RELEASED'),
    });
  });

  it('every job scope, and every scope that is not a job’s, is closed, as when the runner stops', async () => {
    const sandbox = createSandbox(null, { platform: 'linux', log: () => {} });
    const job = jobProcessScope('job-held-sandbox-work', sandbox);
    const chat = openProcessScope('chat-held-sandbox-work', sandbox);
    expect(openJobProcessScopeIds()).toContain('job-held-sandbox-work');
    await _stopSandboxWorkForTests();
    expect(job.isClosed).toBe(true);
    expect(chat.isClosed).toBe(true);
    expect(openJobProcessScopeIds()).not.toContain('job-held-sandbox-work');
  });

  it('what a release could not stop fails the file, quoting it', async () => {
    holdBackend(async (log: SandboxLog) => {
      log('SANDBOX_RELEASE_FAILED', { remaining: ['the sandbox broker: still running'] });
    });
    await expect(_stopSandboxWorkForTests()).rejects.toThrow(
      /^SANDBOX_NOT_RELEASED: .*SANDBOX_RELEASE_FAILED .*the sandbox broker: still running/,
    );
  });
});
