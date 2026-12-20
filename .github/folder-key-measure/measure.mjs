// measure.mjs — measure branch only (measure/folder-key), never merged.
//
//   node measure.mjs tmp             the temporary folder, as written and
//                                    resolved
//   node measure.mjs web            the web sandbox-actions test with a home
//                                    written through an alias: the runner's
//                                    TEMP (an 8.3 short name) on Windows, a
//                                    symbolic link elsewhere
//   node measure.mjs mutation <mode> puts a defect back (policy: the
//                                    sandbox's existence-dependent real();
//                                    shared: the shared rule without its
//                                    climb; backslash: the backslash read as a
//                                    separator on every system; first-probe:
//                                    the path given probed without the rule of
//                                    what is never probed; segments: the rule
//                                    back to the canonical share spelling
//                                    `//server/share`; device-drive: a drive
//                                    alone in its device form probed as the
//                                    volume; climb: the climb without the
//                                    rule; collapse: the runs of separators
//                                    kept as written), runs the
//                                    files that prove the fix BEFORE it (each
//                                    must be green: a file already red proves
//                                    nothing) and after it, restores the file;
//                                    exit 0 only if EVERY file did what it
//                                    should: green before, and red after, or,
//                                    for the backslash files on the real disk,
//                                    red after on POSIX and green after on
//                                    Windows, where a backslash IS a separator
//                                    and the mutation changes nothing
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
      [
        'sandbox policy.test.ts',
        () => vitest('packages/sandbox', ['src/tests/policy.test.ts']),
        'red',
      ],
      ['web sandbox-actions.test.ts', web, 'red'],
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
        'red',
      ],
      [
        'tools markers tests',
        () => vitest('packages/tools', ['src/tests/projects/markers.test.ts']),
        'red',
      ],
    ],
  },
  'first-probe': {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(file, '  if (!probed(path, windows)) return native(path);\n', '');
    },
    runs: [
      // The probes read each system's paths on any machine (the disk is a spy).
      [
        'shared real-path-probes (both systems, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
    ],
  },
  segments: {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(
        file,
        "  const device = segments[0] === '?' || segments[0] === '.';\n" +
          '  if (!device) return segments.length >= 2;\n' +
          "  return segments[1]?.toUpperCase() === 'UNC' ? segments.length >= 4 : segments.length >= 2;\n",
        '  return /^\\/\\/[^/]+\\/[^/]+/.test(path);\n',
      );
    },
    runs: [
      [
        'shared real-path-probes (both systems, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
    ],
  },
  'device-drive': {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(file, '/^(?:\\/\\/[?.]\\/)?([a-z]:)\\/?$/i', '/^([a-z]:)\\/?$/i');
    },
    runs: [
      [
        'shared real-path-probes (both systems, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
    ],
  },
  climb: {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(file, '    if (!probed(parent, windows)) return native(path);\n', '');
    },
    runs: [
      [
        'shared real-path-probes (both systems, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
    ],
  },
  collapse: {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(file, "slashed.slice(lead.length).replace(/\\/+/g, '/')", 'slashed.slice(lead.length)');
    },
    runs: [
      [
        'shared real-path-probes (both systems, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
      [
        'shared real-path (real disk)',
        () => vitest('packages/shared', ['src/tests/real-path.test.ts']),
        'red',
      ],
    ],
  },
  backslash: {
    file: 'packages/shared/src/real-path.ts',
    apply(file) {
      edit(
        file,
        "const slashed = windows ? p.replace(/\\\\/g, '/') : p;",
        "const slashed = p.replace(/\\\\/g, '/');",
      );
    },
    runs: [
      // The probes read POSIX paths on any machine (the disk is a spy): red everywhere.
      [
        'shared real-path-probes (POSIX paths, any machine)',
        () => vitest('packages/shared', ['src/tests/real-path-probes.test.ts']),
        'red',
      ],
      // The real disk: a backslash is a name character on POSIX only.
      [
        'shared real-path (real disk)',
        () => vitest('packages/shared', ['src/tests/real-path.test.ts']),
        'red-on-posix',
      ],
      [
        'sandbox policy.test.ts (real disk)',
        () => vitest('packages/sandbox', ['src/tests/policy.test.ts']),
        'red-on-posix',
      ],
    ],
  },
};

function mutation(mode) {
  const m = MUTATIONS[mode];
  if (!m) throw new Error(`MUTATION_MODE_UNKNOWN: ${mode}`);
  const before = m.runs.map(([name, run]) => [name, run()]);
  m.apply(m.file);
  const results = [];
  try {
    for (const [name, run, expected] of m.runs) {
      const wantRed = expected === 'red' || process.platform !== 'win32';
      results.push([name, run(), wantRed]);
    }
  } finally {
    execFileSync('git', ['checkout', '--', m.file], { stdio: 'inherit' });
    console.log(`restored ${m.file}`);
  }
  let ok = true;
  results.forEach(([name, status, wantRed], i) => {
    const greenBefore = before[i][1] === 0;
    const red = status !== 0;
    const fine = greenBefore && red === wantRed;
    ok &&= fine;
    console.log(
      `MUTATION ${mode}: ${name} before exit ${before[i][1]} (${greenBefore ? 'GREEN' : 'RED, proves nothing'}), after exit ${status} -> ${red ? 'RED' : 'GREEN'}, expected GREEN then ${wantRed ? 'RED' : 'GREEN'} on ${process.platform}: ${fine ? 'AS EXPECTED' : 'NOT AS EXPECTED'}`,
    );
  });
  return ok ? 0 : 1;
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
