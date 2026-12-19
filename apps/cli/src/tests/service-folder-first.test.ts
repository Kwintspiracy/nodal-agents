// service-folder-first.test.ts — `service install` checks the Nodal folder
// before it writes its start script or registers anything (#1217, review
// pass 5); `service uninstall` does not, so that it can still remove a start.
//
// `service install` registers a start of Nodal with the machine: on Windows a
// script written in the Nodal folder and a Run value, on macOS a LaunchAgent,
// on Linux a systemd user unit. It is checked like `up`, the command it
// registers.
//
// The boundaries are doubled, never the command: the system's start manager
// (`execa`: reg, schtasks, systemctl, loginctl) is a stand-in that keeps what
// was registered; the files go to a temporary Nodal folder and a temporary
// user home, for real. The permission reader is the shared stand-in
// (test-kit): "private" unless a test sets a refusal. What is asserted is the
// state those effects leave: the files on disk and what the stand-in keeps.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = await vi.hoisted(async () => {
  // The Nodal folder and the user's home of this file: never the person's own
  // (config.ts reads NODALAI_HOME once, at load).
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nodal-service-folder-'));
  const home = join(root, 'nodal home');
  process.env['NODALAI_HOME'] = home;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  return { root, home };
});

const privacy = vi.hoisted(() => ({ refusal: null as string | null }));

/** What the machine's start manager keeps: Run values, enabled units. */
const machine = vi.hoisted(() => ({
  run: new Map<string, string>(),
  units: new Set<string>(),
}));

vi.mock('@nodal-agents/shared/private-folder', async (importOriginal) => {
  const { privateFolderAnswering } = await import('@nodal-agents/test-kit/private-folder-fake');
  return privateFolderAnswering(
    await importOriginal<typeof import('@nodal-agents/shared/private-folder')>(),
    privacy,
  );
});

// How this process was launched: as the CLI script would be.
vi.mock('../lib/env.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/env.ts')>()),
  currentCliLaunchArgv: (): string[] => ['/usr/bin/node', '/opt/nodal-agents/dist/cli.js'],
}));

vi.mock('execa', () => ({
  execa: async (cmd: string, args: readonly string[]) => {
    const answer = (exitCode: number, out = ''): object => ({ exitCode, all: out, stdout: out });
    const name = args[args.indexOf('/v') + 1] ?? '';
    if (cmd === 'schtasks') return answer(1);
    if (cmd === 'reg') {
      const [verb, key = ''] = args;
      const id = `${key}\\${name}`;
      if (verb === 'add') {
        machine.run.set(id, args[args.indexOf('/d') + 1] ?? '');
        return answer(0);
      }
      if (!machine.run.has(id)) return answer(1, 'ERROR: unable to find the value.');
      if (verb === 'delete') machine.run.delete(id);
      return answer(
        0,
        `${key}\r\n    ${name}    REG_EXPAND_SZ    ${machine.run.get(id) ?? ''}\r\n`,
      );
    }
    if (cmd === 'systemctl') {
      const [, verb, unit = ''] = args;
      if (verb === 'enable') machine.units.add(unit);
      if (verb === 'disable') machine.units.delete(unit);
      if (verb === 'is-enabled') {
        return machine.units.has(unit) ? answer(0, 'enabled\n') : answer(1, 'not-found\n');
      }
      return answer(0);
    }
    if (cmd === 'loginctl') return answer(0, 'Linger=no\n');
    return answer(1);
  },
}));

import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runService } from '../commands/service.ts';
import { _forgetSaidCheckingForTests } from '../lib/start-lock.ts';

/** Every file under the temporary root, relative to it. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(relative(paths.root, p));
  }
  return out.sort();
}

/** What a registered start leaves on this platform: its file, and its registration. */
function registeredStart(): { files: string[]; registered: boolean } {
  return {
    files: filesUnder(paths.root),
    registered: machine.run.size > 0 || machine.units.size > 0,
  };
}

const LINE = (): string => `Checking that the Nodal folder ${paths.home} is private…`;

beforeEach(() => {
  _forgetSaidCheckingForTests();
  privacy.refusal = null;
  machine.run.clear();
  machine.units.clear();
  for (const entry of readdirSync(paths.root)) {
    rmSync(join(paths.root, entry), { recursive: true, force: true });
  }
  mkdirSync(paths.home, { recursive: true });
});
afterAll(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

/** What `service` wrote on the real stdout and stderr, and how it ended. */
async function run(
  action: 'install' | 'uninstall',
  opts: { json?: boolean } = {},
): Promise<{ out: string; errOut: string; err: unknown }> {
  let out = '';
  let errOut = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  const spyErr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    errOut += String(chunk);
    return true;
  });
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    out += `${parts.map(String).join(' ')}\n`;
  });
  try {
    const err = await runService(action, opts).then(
      () => null,
      (e: unknown) => e,
    );
    return { out, errOut, err };
  } finally {
    spy.mockRestore();
    spyErr.mockRestore();
    log.mockRestore();
  }
}

const supported = ['win32', 'darwin', 'linux'].includes(process.platform);

describe.skipIf(!supported)(
  'service install checks the Nodal folder before it writes or registers anything @cap:installer-et-demarrer/moteur',
  () => {
    it('a folder that cannot be private: the folder refusal; no file written, nothing registered', async () => {
      privacy.refusal = 'its owner is another account';
      const { out, err } = await run('install');
      expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
      expect((err as Error).message).toContain(`The folder ${paths.home} is not private`);
      expect(out).toContain(LINE());
      expect(registeredStart()).toEqual({ files: [], registered: false });
    });

    it('a private folder: the step said, then the start written and registered, as before', async () => {
      const { out, err } = await run('install');
      expect(err).toBeNull();
      expect(out.split(LINE()).length - 1).toBe(1);
      expect(out).toContain('Nodal starts when you log in');
      const start = registeredStart();
      expect(start.registered).toBe(true);
      expect(start.files).toHaveLength(1);
      if (process.platform === 'win32') {
        expect(start.files).toEqual([join('nodal home', 'autostart.cmd')]);
      }
    });

    it('uninstall on a folder that cannot be private: not checked, the start removed', async () => {
      await run('install');
      expect(registeredStart().registered).toBe(true);
      _forgetSaidCheckingForTests();
      privacy.refusal = 'its owner is another account';
      const { out, err } = await run('uninstall');
      expect(err).toBeNull();
      expect(out).not.toContain(LINE());
      expect(out).toContain('Nodal does not start with this machine');
      expect(registeredStart()).toEqual({ files: [], registered: false });
    });
  },
);

// A command whose stdout is a document says its step lines on stderr: the
// dashboard and any other caller read stdout as one JSON document.
describe.skipIf(!supported)(
  'service install --json: stdout is one document, the step is said on stderr @cap:installer-et-demarrer/moteur',
  () => {
    it('a private folder: the whole stdout parses as one JSON document; the step line is on stderr', async () => {
      const { out, errOut, err } = await run('install', { json: true });
      expect(err).toBeNull();
      expect(JSON.parse(out)).toMatchObject({ state: 'at_login' });
      expect(out).not.toContain('Checking that the Nodal folder');
      expect(errOut).toContain(LINE());
      expect(registeredStart().registered).toBe(true);
    });

    it('a folder that cannot be private: refused, nothing on stdout (no partial document), the step on stderr', async () => {
      privacy.refusal = 'its owner is another account';
      const { out, errOut, err } = await run('install', { json: true });
      expect((err as { code?: string }).code).toBe('PRIVATE_FOLDER_NOT_PRIVATE');
      expect(out).toBe('');
      expect(errOut).toContain(LINE());
      expect(registeredStart()).toEqual({ files: [], registered: false });
    });
  },
);
