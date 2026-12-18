// nodal-config-file.test.ts — every write of config.json: short lock, re-read
// under it, a mutation of what was read, a whole file renamed into place.
//
// On a real file in a temporary folder. The two writers of the interleaving
// cases are this process twice, ordered by a barrier, not by a sleep: the
// first is held just before its rename until the second has found the lock
// taken. The same mechanism with a writer killed outright lives in
// apps/cli/src/tests/config-writers.test.ts, which can run a child process.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NodalConfigFileError,
  UNCHANGED,
  configLockPath,
  updateNodalConfig,
  type ConfigObject,
} from '../nodal-config-file';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nodal-config-file-'));
  file = join(dir, 'config.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BASE = { ports: { web: 3100, runner: 3101, postgres: 25532 }, workerSecret: 'w'.repeat(64) };

function onDisk(): ConfigObject {
  return JSON.parse(readFileSync(file, 'utf-8')) as ConfigObject;
}

async function refusal(p: Promise<unknown>): Promise<NodalConfigFileError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof NodalConfigFileError) return err;
    throw err;
  }
  throw new Error('the write went through');
}

/** Two writers, the first held before its rename until the second has met its lock. */
async function interleave(
  first: (cur: ConfigObject | null) => ConfigObject,
  second: (cur: ConfigObject | null) => ConfigObject,
): Promise<void> {
  let letFirstGo!: () => void;
  const firstMayRename = new Promise<void>((r) => (letFirstGo = r));
  let secondRead: ConfigObject | null | undefined;
  const a = updateNodalConfig(file, first, { beforeRename: () => firstMayRename });
  // The second starts only once the first holds the lock (its mutation ran).
  await waitUntil(() => existsSync(configLockPath(file)));
  const b = updateNodalConfig(
    file,
    (cur) => {
      secondRead = cur;
      return second(cur);
    },
    { onLockBusy: () => letFirstGo() },
  );
  await Promise.all([a, b]);
  // The second decided on what the first had written, not on what it saw before.
  expect(secondRead).toEqual(expect.objectContaining(first({})));
}

async function waitUntil(cond: () => boolean): Promise<void> {
  while (!cond()) await new Promise((r) => setImmediate(r));
}

const upWritesPassword = (cur: ConfigObject | null): ConfigObject => ({
  ...cur,
  postgresPassword: 'p'.repeat(32),
});
const dashboardWritesAuth = (cur: ConfigObject | null): ConfigObject => ({
  ...cur,
  auth: { mode: 'local-auth' },
});

describe('updateNodalConfig @cap:installer-et-demarrer/moteur', () => {
  it('a start writing the password while the dashboard writes a setting: both are kept', async () => {
    writeFileSync(file, JSON.stringify(BASE));
    await interleave(upWritesPassword, dashboardWritesAuth);
    expect(onDisk()).toEqual({
      ...BASE,
      postgresPassword: 'p'.repeat(32),
      auth: { mode: 'local-auth' },
    });
  });

  it('the dashboard writing a setting while a start writes the password: both are kept', async () => {
    writeFileSync(file, JSON.stringify(BASE));
    await interleave(dashboardWritesAuth, upWritesPassword);
    expect(onDisk()).toEqual({
      ...BASE,
      postgresPassword: 'p'.repeat(32),
      auth: { mode: 'local-auth' },
    });
  });

  it('a write cut short before its rename leaves the old file whole, and no lock behind', async () => {
    writeFileSync(file, JSON.stringify(BASE));
    const before = readFileSync(file, 'utf-8');
    const err = await refusal(
      updateNodalConfig(file, upWritesPassword, {
        beforeRename: () => {
          throw new Error('cut');
        },
      }),
    );
    expect(err.code).toBe('CONFIG_WRITE_FAILED');
    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['config.json']);
    // The next writer is not stopped by anything left behind.
    await updateNodalConfig(file, dashboardWritesAuth);
    expect(onDisk()).toEqual({ ...BASE, auth: { mode: 'local-auth' } });
  });

  it('creates the file when there is none, and writes nothing when the mutation changes nothing', async () => {
    expect(await updateNodalConfig(file, () => UNCHANGED)).toBeNull();
    expect(existsSync(file)).toBe(false);
    await updateNodalConfig(file, (cur) => (cur === null ? BASE : UNCHANGED));
    expect(onDisk()).toEqual(BASE);
    const mtime = statSync(file).mtimeMs;
    expect(await updateNodalConfig(file, () => UNCHANGED)).toEqual(BASE);
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('a mutation that throws writes nothing, says why, and releases the lock', async () => {
    writeFileSync(file, JSON.stringify(BASE));
    await expect(
      updateNodalConfig(file, () => {
        throw new Error('REFUSED_BY_THE_CALLER');
      }),
    ).rejects.toThrow('REFUSED_BY_THE_CALLER');
    expect(onDisk()).toEqual(BASE);
    expect(existsSync(configLockPath(file))).toBe(false);
  });

  it('a file that is not a JSON object is refused by name, never overwritten', async () => {
    for (const content of ['{"ports":', '[]', '"text"']) {
      writeFileSync(file, content);
      const err = await refusal(updateNodalConfig(file, () => BASE));
      expect(err.code).toBe('CONFIG_UNREADABLE');
      expect(err.message).toContain(file);
      expect(readFileSync(file, 'utf-8')).toBe(content);
    }
  });

  it('a lock held longer than the wait: CONFIG_LOCK_HELD naming the file and its live holder', async () => {
    writeFileSync(file, JSON.stringify(BASE));
    writeFileSync(
      configLockPath(file),
      JSON.stringify({ pid: process.pid, nonce: 'x'.repeat(32), since: 'then' }),
    );
    const err = await refusal(updateNodalConfig(file, upWritesPassword, { waitMs: 200 }));
    expect(err.code).toBe('CONFIG_LOCK_HELD');
    expect(err.message).toContain(configLockPath(file));
    expect(err.message).toContain(`pid ${process.pid}`);
    expect(err.message).not.toContain('no longer running');
    expect(onDisk()).toEqual(BASE);
  });

  it('the file is its owner’s alone, from the moment it exists', async () => {
    await updateNodalConfig(file, () => BASE);
    if (process.platform === 'win32') {
      const acl = execFileSync('icacls', [file], { encoding: 'utf-8', windowsHide: true });
      expect(acl).toContain(`${process.env['USERNAME']}:(F)`);
      // Nothing inherited from the folder: the grant above is the only one.
      expect(acl).not.toContain('(I)');
    } else {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});
