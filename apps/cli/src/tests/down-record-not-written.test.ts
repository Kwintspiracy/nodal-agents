// down-record-not-written.test.ts — `down` on a folder where the record of the
// processes cannot be written (a disk that cannot keep it private) still does
// its job, and says the record was not updated.
//
// `down` is what a person runs after `up` refused such a folder: it must work
// there. Never the owner's `~/.nodalai`: NODALAI_HOME is a temp dir, set
// before the first import.

import { describe, it, expect, vi, afterAll } from 'vitest';
import type * as ProcessesModule from '../lib/processes.ts';

const home = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodal-down-record-'));
  fs.mkdirSync(path.join(dir, 'pids'), { recursive: true });
  process.env['NODALAI_HOME'] = dir;
  return dir;
});

const REFUSAL =
  'Could not make the new version of the record private to its owner: the disk keeps no permissions';

vi.mock('../lib/processes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessesModule>();
  const { StateFileError } = await import('@nodal-agents/shared/state-files');
  return {
    ...actual,
    clearPids: vi.fn(() => {
      throw new StateFileError('STATE_FILE_NOT_PRIVATE', 'processes.json', REFUSAL);
    }),
  };
});

import { rmSync } from 'node:fs';
import { runDown } from '../commands/down.ts';

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('down where the record cannot be written @cap:installer-et-demarrer/moteur', () => {
  it('finishes, and says the record was not updated, with the reason', async () => {
    const printed: string[] = [];
    const out = vi.spyOn(console, 'log').mockImplementation(((line: unknown) => {
      printed.push(String(line));
    }) as never);
    let thrown: unknown = null;
    try {
      await runDown();
    } catch (err) {
      thrown = err;
    } finally {
      out.mockRestore();
    }
    expect(thrown).toBeNull();
    const text = printed.join('\n');
    expect(text).toContain(REFUSAL);
    expect(text).toContain('the record of the processes was not updated');
  });
});
