// register-instance-concurrent.test.ts — two processes of the SAME instance
// register it at the same moment, and both succeed.
//
// Every `up` registers its instance before it opens its folder (openNodalHome,
// packages/shared/src/nodal-instances.ts). Two `up` started together on one
// folder — measured on #1251 — wrote the same registry file at the same
// moment, and on Windows one rename failed with EPERM: that start died with
// "Cannot register this instance" before it could even meet the start lock.
// The registry promises that it holds the instance's entry; it does, so both
// registrations are kept.
//
// Real processes, each registering in a tight loop, on a temporary user
// profile: the race is the OS's, not a mock's.

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNodalInstances } from '@nodal-agents/shared/nodal-instances';

const root = mkdtempSync(join(tmpdir(), 'nodal-register-race-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/register-instance.fixture.ts', import.meta.url));

function register(user: string, home: string, times: number): Promise<string> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = home;
  env['USERPROFILE'] = user;
  env['HOME'] = user;
  const child = spawn(process.execPath, ['--import', 'tsx', fixture, String(times)], {
    cwd: cliDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (b: Buffer) => (output += b.toString()));
  child.stderr.on('data', (b: Buffer) => (output += b.toString()));
  return new Promise((resolve) => child.once('exit', () => resolve(output)));
}

describe('the instance registry under concurrent registrations @cap:installer-et-demarrer/moteur', () => {
  it('six processes registering the same instance 200 times each all succeed, and the entry is whole', async () => {
    const user = join(root, 'user');
    mkdirSync(user);
    const home = join(root, 'home');
    const outputs = await Promise.all(Array.from({ length: 6 }, () => register(user, home, 200)));
    for (const output of outputs) expect(output).toContain('OK');
    const records = readNodalInstances(user);
    expect(records.map((r) => r.home)).toEqual([home]);
    expect(records[0]!.entries['config.json']).toBe(join(home, 'config.json'));
  }, 120_000);
});
