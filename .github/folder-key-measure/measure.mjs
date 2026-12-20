// measure.mjs — measure branch only (measure/folder-key), never merged.
//
//   node measure.mjs tmp             the temporary folder, as written and
//                                    resolved
//   node measure.mjs web            the web sandbox-actions test with a home
//                                    written through an alias: the runner's
//                                    TEMP (an 8.3 short name) on Windows, a
//                                    symbolic link elsewhere
//   node measure.mjs mutation <mode> puts back the existence-dependent key
//                                    (policy: the sandbox's real(); shared:
//                                    the shared rule), runs the files that
//                                    prove the fix, restores the file; exit 0
//                                    only if EVERY file went red
//   node measure.mjs summary         the outcome of each step, against what
//                                    it should be; always exit 0
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const win = process.platform === 'win32';

function vitest(cwd, files, env = process.env) {
  const r = spawnSync('pnpm', ['exec', 'vitest', 'run', ...files, '--reporter=verbose'], {
    cwd,
    stdio: 'inherit',
    shell: win,
    windowsHide: true,
    env,
  });
  return r.status ?? 1;
}

function aliasedHome() {
  let home;
  if (win) {
    home = join(tmpdir(), 'folder-key-home');
    mkdirSync(join(home, '.nodalai'), { recursive: true });
  } else {
    const real = join(tmpdir(), 'folder-key-home-real');
    mkdirSync(join(real, '.nodalai'), { recursive: true });
    home = join(tmpdir(), 'folder-key-home');
    rmSync(home, { force: true });
    symlinkSync(real, home, 'dir');
  }
  const resolved = realpathSync.native(home);
  console.log(`home as written: ${home}`);
  console.log(`home resolved:   ${resolved}`);
  if (resolved === home) throw new Error('NO_ALIAS: the home is not written with an alias here');
  return home;
}

function web() {
  const home = aliasedHome();
  return vitest('apps/web', ['src/lib/__tests__/sandbox-actions.test.ts'], {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NODALAI_HOME: join(home, '.nodalai'),
  });
}

function edit(file, from, to) {
  const s = readFileSync(file, 'utf8');
  if (!s.includes(from)) throw new Error(`MUTATION_ANCHOR_MISSING: ${file}`);
  writeFileSync(file, s.replace(from, to));
  console.log(`mutated ${file}`);
}

const MUTATIONS = {
  policy: {
    file: 'packages/sandbox/src/policy.ts',
    apply(file) {
      edit(
        file,
        'function real(path: string): string {\n  return realPathOf(resolve(path));\n}',
        'function real(path: string): string {\n  try {\n    return realpathSync.native(path);\n  } catch {\n    return resolve(path);\n  }\n}\nvoid realPathOf;',
      );
      edit(
        file,
        'import { existsSync, mkdirSync,',
        "import { realpathSync } from 'node:fs';\nimport { existsSync, mkdirSync,",
      );
    },
    runs: [
      ['sandbox policy.test.ts', () => vitest('packages/sandbox', ['src/tests/policy.test.ts'])],
      ['web sandbox-actions.test.ts', web],
    ],
  },
  shared: {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(
        file,
        '    // absent, or an alias of an absent path: one level up.\n  }',
        '    return native(path);\n  }',
      );
    },
    runs: [
      [
        'shared real-path tests',
        () =>
          vitest('packages/shared', [
            'src/tests/real-path.test.ts',
            'src/tests/real-path-probes.test.ts',
          ]),
      ],
      [
        'tools markers tests',
        () =>
          vitest('packages/tools', [
            'src/tests/projects/markers.test.ts',
            'src/tests/projects/markers-unc.test.ts',
          ]),
      ],
    ],
  },
};

function mutation(mode) {
  const m = MUTATIONS[mode];
  if (!m) throw new Error(`MUTATION_MODE_UNKNOWN: ${mode}`);
  m.apply(m.file);
  const results = [];
  try {
    for (const [name, run] of m.runs) results.push([name, run()]);
  } finally {
    execFileSync('git', ['checkout', '--', m.file], { stdio: 'inherit' });
    console.log(`restored ${m.file}`);
  }
  for (const [name, status] of results) {
    console.log(
      `MUTATION ${mode}: ${name} exit ${status} -> ${status !== 0 ? 'RED, caught' : 'GREEN, NOT caught'}`,
    );
  }
  return results.every(([, status]) => status !== 0) ? 0 : 1;
}

function summary() {
  const steps = JSON.parse(process.env.STEP_OUTCOMES ?? '{}');
  for (const [name, outcome] of Object.entries(steps)) {
    const verdict = outcome === 'success' ? 'AS EXPECTED' : 'NOT AS EXPECTED';
    console.log(`${name.padEnd(22)} ${String(outcome).padEnd(10)} ${verdict}`);
  }
  return 0;
}

function tmp() {
  const t = tmpdir();
  console.log(`as written: ${t}`);
  console.log(`resolved:   ${realpathSync.native(t)}`);
  return 0;
}

const COMMANDS = { tmp, web, mutation, summary };
const [cmd, arg] = process.argv.slice(2);
if (!(cmd in COMMANDS)) throw new Error(`MEASURE_COMMAND_UNKNOWN: ${cmd}`);
process.exit(COMMANDS[cmd](arg));
