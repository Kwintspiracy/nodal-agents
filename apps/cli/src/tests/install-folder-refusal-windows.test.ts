// install-folder-refusal-windows.test.ts — a database is never created or
// started from a folder whose name the system shell would rewrite (#1279).
//
// On Windows the folder of Postgres's binaries reaches `cmd` at every start,
// whatever Nodal does: pg_ctl runs the server through `cmd /C`, and the
// postmaster itself runs `"<its own path>" -V` through `popen`, i.e. `cmd /c`
// (`postgres-launch.ts`). A name `cmd` rewrites (`%NAME%` when NAME is
// defined, `%CD%`, `!NAME!` with delayed expansion on) breaks the start in
// ways Postgres reports far from the cause. Nodal asks the shell, with the
// launch's own environment, before the creation AND before every start, and
// refuses such a folder, naming it.
//
// REAL: Postgres's binaries are copied into folders with such names, and the
// real start (`startEmbeddedPostgres`) is run from them, with the real `cmd`
// and the real `node`. Only where the binaries are is replaced (the module
// that reads the package's `binary.js`).
//
// The file runs only where the job declares it (`NODAL_INSTALL_FOLDER_PROBE=1`,
// the `windows-install-folder-refusals` job of `ci-windows.yml`; declared off
// Windows every case is skipped, and the job's `expect-tests-ran --no-skip`
// names them). Everything it
// creates is its own (copies of the binaries, data directories, the clusters it
// starts and stops), except ONE thing: the `!NAME!` case turns on delayed
// expansion in this account's `cmd` settings (HKCU\Software\Microsoft\Command
// Processor, DelayedExpansion). That case runs only under its own variable
// (`NODAL_CMD_SETTINGS_PROBE=1`) AND in GitHub Actions (`GITHUB_ACTIONS=true`),
// and is skipped otherwise, the reason in its title. It puts back the value it
// found (absent, or its type and data) in a `finally` and reads it again; the
// job's `always()` step deletes the value whatever happened.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const where = vi.hoisted(() => ({ native: null as string | null }));

vi.mock('../lib/embedded-postgres-module.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/embedded-postgres-module.ts')>();
  return {
    ...actual,
    importEmbeddedPostgresBinaries: async () => {
      if (where.native === null) return actual.importEmbeddedPostgresBinaries();
      const bin = `${where.native}\\bin`;
      return {
        initdb: `${bin}\\initdb.exe`,
        pg_ctl: `${bin}\\pg_ctl.exe`,
        postgres: `${bin}\\postgres.exe`,
      };
    },
  };
});

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { importEmbeddedPostgresBinaries } from '../lib/embedded-postgres-module.ts';
import { findFreePort } from '../lib/ports.ts';
import { askTheShell } from '../lib/postgres-launch.ts';
import { livePostmasterPid, startEmbeddedPostgres, stopCluster } from '../lib/postgres.ts';
import { stopRealCluster, stopTestCluster } from './cluster-probe.ts';

// Every stop of a database here goes through stopRealCluster (#1330): asked
// again while the system does not answer, within Q = STOP_QUESTIONS_BUDGET_MS
// (30 s, pinned in cluster-probe.test.ts). A case that stops one has what it
// had, plus Q, written as a number so that the test keeps its form.

const PROBE = process.env['NODAL_INSTALL_FOLDER_PROBE'] === '1';
const ON_WINDOWS = process.platform === 'win32';
const PASSWORD = 'install-folder-refusal-0123456789';
const VAR = 'NODAL_FOLDER_PROBE_VAR';
const CMD_KEY = 'HKCU\\Software\\Microsoft\\Command Processor';
/** The one case that changes an account setting runs only in CI, under its own variable. */
const CMD_SETTINGS =
  process.env['NODAL_CMD_SETTINGS_PROBE'] === '1' && process.env['GITHUB_ACTIONS'] === 'true';

/** `DelayedExpansion` of this account's cmd settings as `reg` reads it, or null when absent. */
async function readDelayedExpansion(): Promise<{ type: string; data: string } | null> {
  const r = await execa('reg', ['query', CMD_KEY, '/v', 'DelayedExpansion'], { reject: false });
  const found = /DelayedExpansion\s+(REG_\w+)\s+(.*)$/im.exec(r.stdout);
  if (found) return { type: found[1]!, data: found[2]!.trim() };
  if (r.exitCode === 1 && /unable to find/i.test(r.stderr)) return null;
  throw new Error(
    `could not read ${CMD_KEY}\\DelayedExpansion (exit ${String(r.exitCode)}): ${r.stderr}`,
  );
}

const root = PROBE && ON_WINDOWS ? mkdtempSync(join(tmpdir(), 'nodal-folder-')) : '';
let n = 0;

/** A copy of Postgres's `native` folder under `<root>\<n>\<name>\native`. */
async function installIn(name: string): Promise<{ native: string; bin: string; home: string }> {
  where.native = null;
  const real = (await importEmbeddedPostgresBinaries())?.pg_ctl;
  if (typeof real !== 'string') throw new Error('the package gave no pg_ctl');
  const home = join(root, String(n++));
  const native = join(home, name, 'native');
  mkdirSync(dirname(native), { recursive: true });
  cpSync(dirname(dirname(real)), native, { recursive: true });
  where.native = native;
  return { native, bin: join(native, 'bin'), home };
}

const started: string[] = [];

// A database a case left running is stopped through the one stop, asked again
// while the system does not answer, and one that is still there fails the case
// (#1330): before, the result was dropped. A case starts one running database
// at most: the hook's default (60 s) plus one stop's questions.
afterEach(async () => {
  where.native = null;
  delete process.env[VAR];
  for (const dataDir of started.splice(0)) {
    if (livePostmasterPid(dataDir) !== null) {
      await stopTestCluster({ stop: () => stopCluster(dataDir, 60_000) });
    }
  }
}, 90_000); // the default 60 s + 1 stop x Q

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** What is next to the data directory: nothing a refused creation could have left. */
const besideData = (home: string): string[] =>
  existsSync(home) ? readdirSync(home).filter((e) => e.startsWith('pg-data')) : [];

const LOADED = { pg_ctl: 'exit 0', initdb: 'exit 0', postgres: 'exit 0' };

/** Each program of `bin` run there with `-V`: its exit, and what it said when not 0. */
async function loadsIn(bin: string): Promise<Record<string, string>> {
  const loads: Record<string, string> = {};
  for (const exe of ['pg_ctl', 'initdb', 'postgres']) {
    const r = await execa(join(bin, `${exe}.exe`), ['-V'], { reject: false, timeout: 60_000 });
    loads[exe] = `exit ${String(r.exitCode)}${r.exitCode === 0 ? '' : ` ${r.stderr}`}`;
  }
  return loads;
}

/** The database of `home` created, started and stopped: the stop's state, or what failed. */
async function startAndStop(home: string): Promise<string> {
  try {
    const { result } = await startFrom(home);
    const handle = (await result) as Awaited<ReturnType<typeof startEmbeddedPostgres>>;
    return (await stopRealCluster(`the stop of ${home}`, () => handle.stop())).state;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

async function startFrom(home: string): Promise<{ dataDir: string; result: Promise<unknown> }> {
  const dataDir = join(home, 'pg-data');
  started.push(dataDir);
  const port = await findFreePort('postgres', 26300);
  return {
    dataDir,
    result: startEmbeddedPostgres(dataDir, port, PASSWORD, join(home, 'logs')),
  };
}

const refusal = (bin: string): string =>
  `EMBEDDED_POSTGRES_FOLDER_REWRITTEN: Postgres is installed in ${bin}, and the system shell ` +
  "would rewrite that folder's name; Postgres hands it to that shell at every start. " +
  'Install nodal-agents in a folder whose name the shell leaves as it is.';

describe.runIf(PROBE && ON_WINDOWS)(
  'a folder the system shell would rewrite is refused before anything is created or started (#1279) @cap:installer-et-demarrer/moteur',
  () => {
    it('`%NAME%` with NAME defined: refused at the creation, named, nothing created', async () => {
      const { bin, home } = await installIn(`a%${VAR}%b`);
      process.env[VAR] = 'x';
      const { dataDir, result } = await startFrom(home);
      await expect(result).rejects.toThrow(refusal(bin));
      expect(existsSync(dataDir)).toBe(false);
      expect(besideData(home)).toEqual([]);
    }, 300_000);

    it('`%NAME%` with NAME undefined: created and started; NAME defined later: refused at the next start', async () => {
      const { bin, home } = await installIn(`a%${VAR}%b`);
      const first = await startFrom(home);
      const handle = (await first.result) as Awaited<ReturnType<typeof startEmbeddedPostgres>>;
      expect((await stopRealCluster(`the stop of ${home}`, () => handle.stop())).state).toBe(
        'stopped',
      );

      process.env[VAR] = 'x';
      const again = await startFrom(home);
      await expect(again.result).rejects.toThrow(refusal(bin));
      expect(livePostmasterPid(again.dataDir)).toBeNull();
    }, 330_000); // 300 s + 1 stop x Q

    // A name the shell would not leave as it is is refused without being
    // handed to it. The question runs in the folder of the binaries: a
    // witness file there would say the name was handed over.
    it('a `%NAME%` defined in the environment: refused without being handed to cmd, witness absent', async () => {
      const { bin, home } = await installIn(`a%${VAR}%&mkdir witness&b`);
      process.env[VAR] = 'q"q';
      const { dataDir, result } = await startFrom(home);
      await expect(result).rejects.toThrow(refusal(bin));
      expect(`witness ${existsSync(join(bin, 'witness')) ? 'present' : 'absent'}`).toBe(
        'witness absent',
      );
      expect(existsSync(dataDir)).toBe(false);
    }, 300_000);

    // `askTheShell` is the question alone, without the check of the name: a
    // `%NAME%` whose NAME is defined, handed to the real cmd, comes back
    // otherwise, also after an undefined one (cmd resumes at the second `%`).
    // No name the question accepts is lost to the check.
    it('a `%NAME%` refused before cmd is asked is one cmd rewrites anyway', async () => {
      process.env[VAR] = 'x';
      const seen: Record<string, string> = {};
      for (const name of [`a%${VAR}%b`, `a%NODAL_FOLDER_PROBE_UNSET%${VAR}%b`]) {
        const bin = join(root, String(n++), name, 'bin');
        mkdirSync(bin, { recursive: true });
        seen[name] = await askTheShell(bin, process.env).then(
          () => 'passes',
          (e: unknown) => (e instanceof Error ? e.message.split(':')[0]! : String(e)),
        );
      }
      expect(seen).toEqual({
        [`a%${VAR}%b`]: 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
        [`a%NODAL_FOLDER_PROBE_UNSET%${VAR}%b`]: 'EMBEDDED_POSTGRES_FOLDER_REWRITTEN',
      });
    }, 60_000);

    it('`%CD%`, which cmd always defines: refused at the creation', async () => {
      const { bin, home } = await installIn('a%CD%b');
      const { dataDir, result } = await startFrom(home);
      await expect(result).rejects.toThrow(refusal(bin));
      expect(existsSync(dataDir)).toBe(false);
    }, 300_000);

    // The one case that changes something outside its own files and processes:
    // this account's `cmd` setting `DelayedExpansion`. It runs only under its
    // own variable AND in GitHub Actions, never on a person's machine, and
    // puts back the value it found (absent, or its type and data) in a
    // `finally`; the job's `always()` step is the second net.
    (CMD_SETTINGS ? it : it.skip)(
      CMD_SETTINGS
        ? "`!NAME!` with delayed expansion on in this account's cmd settings: refused"
        : "`!NAME!` with delayed expansion on: skipped, it changes this account's cmd settings and runs only in CI (NODAL_CMD_SETTINGS_PROBE=1 and GITHUB_ACTIONS=true)",
      async () => {
        const before = await readDelayedExpansion();
        await execa('reg', [
          'add',
          CMD_KEY,
          '/v',
          'DelayedExpansion',
          '/t',
          'REG_DWORD',
          '/d',
          '1',
          '/f',
        ]);
        try {
          const { bin, home } = await installIn(`a!${VAR}!b`);
          process.env[VAR] = 'x';
          const { dataDir, result } = await startFrom(home);
          await expect(result).rejects.toThrow(refusal(bin));
          expect(existsSync(dataDir)).toBe(false);
        } finally {
          await (before === null
            ? execa('reg', ['delete', CMD_KEY, '/v', 'DelayedExpansion', '/f'])
            : execa('reg', [
                'add',
                CMD_KEY,
                '/v',
                'DelayedExpansion',
                '/t',
                before.type,
                '/d',
                before.type === 'REG_DWORD' ? String(Number(before.data)) : before.data,
                '/f',
              ]));
          expect(await readDelayedExpansion()).toEqual(before);
        }
      },
      300_000,
    );

    // Each case reads, softly, so that one run says everything: whether each
    // program of the folder loads there (asked directly, no shell, no
    // window), then whether the database is created, started and stopped.
    for (const name of ['a b', 'a&b', "a'b", 'a(b)', 'a,b', 'a^b']) {
      it(`a name the shell leaves as it is (${name}): created, started, stopped`, async () => {
        const { bin, home } = await installIn(name);
        expect.soft(await loadsIn(bin)).toEqual(LOADED);
        expect.soft(await startAndStop(home)).toBe('stopped');
      }, 330_000); // 300 s + 1 stop x Q
    }

    // A `;` in the folder of the programs, or in a parent: Windows no longer
    // loads their libraries (all three exit 0xC0000135 on `-V`, runs
    // 50450592073 and 50451610979). Refused before anything is created.
    for (const name of ['a;b', 'p;q\\plain']) {
      it(`a ';' in the path of the programs (${name}): refused, said, nothing created`, async () => {
        const { bin, home } = await installIn(name);
        const { dataDir, result } = await startFrom(home);
        await expect(result).rejects.toThrow(
          `EMBEDDED_POSTGRES_FOLDER_UNLOADABLE: Postgres is installed in ${bin}, and Windows does ` +
            "not load a program's libraries from a folder whose path holds a ';'. Nothing was created.",
        );
        expect(existsSync(dataDir)).toBe(false);
        expect(besideData(home)).toEqual([]);
      }, 300_000);
    }

    it('a data folder whose path holds `;`, the binaries in an ordinary one: created, started, stopped', async () => {
      const { home } = await installIn('ordinary');
      const dataHome = join(home, 'd;e');
      mkdirSync(dataHome);
      expect.soft(await startAndStop(dataHome)).toBe('stopped');
    }, 330_000); // 300 s + 1 stop x Q

    it('a shell that cannot be reached stops the start, said: no folder is assumed fine', async () => {
      const { bin, home } = await installIn('plain');
      const comspec = process.env['ComSpec'];
      process.env['ComSpec'] = join(root, 'no-such-shell.exe');
      try {
        const { dataDir, result } = await startFrom(home);
        await expect(result).rejects.toThrow(
          `EMBEDDED_POSTGRES_SHELL_UNANSWERED: could not ask the system shell (${join(root, 'no-such-shell.exe')}) how it reads the folder ${bin}: it could not be started`,
        );
        expect(existsSync(dataDir)).toBe(false);
      } finally {
        process.env['ComSpec'] = comspec;
      }
    }, 300_000);
  },
);
