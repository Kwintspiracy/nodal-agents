// interrupt.mjs — measure only (measure/test-profile-guard), Linux. What a run
// interrupted by Ctrl+C leaves in the run's temporary directory.
//
// A vitest run of three files that wait, merging the shared base, is started
// with absolute paths. Once the run folder holds the three files' profiles
// (never on a timer: a run that ends before that is said, with ALL its
// output), it receives a signal, three ways:
//   main   SIGINT to vitest's main process alone;
//   group  SIGINT to its whole process group, as a terminal's Ctrl+C does (the
//          run is started in a group of its own for that, and only that group
//          is signalled);
//   term   SIGTERM to vitest's main process alone.
// Then, once the main process is gone and 3 s have passed, the run's temporary
// directory is listed: the run folder, and the profiles in it. A variant that
// fails says so on its line and the next one runs. Always exits 0.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const say = (line) => console.log(`MEASURE interrupt ${line}`);
// vitest reads `--config` from `--root`: both are absolute, or the run dies
// reading its configuration (run 50564155943).
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURE = join(ROOT, 'packages', 'test-kit', 'src', 'tests', 'fixtures', 'interrupt-measure');
const VITEST_BIN = join(
  dirname(
    createRequire(join(ROOT, 'packages', 'test-kit', 'package.json')).resolve(
      'vitest/package.json',
    ),
  ),
  'vitest.mjs',
);
const FILES = 3;
const PROFILES_BOUND_MS = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeFixture() {
  mkdirSync(FIXTURE, { recursive: true });
  writeFileSync(
    join(FIXTURE, 'vitest.config.ts'),
    "import { defineConfig, mergeConfig } from 'vitest/config';\n" +
      "import { baseConfig } from '../../../../../../vitest.base.ts';\n" +
      "export default mergeConfig(baseConfig, defineConfig({ test: { include: ['*.fixture.ts'] } }));\n",
  );
  for (let n = 1; n <= FILES; n++) {
    writeFileSync(
      join(FIXTURE, `wait${n}.fixture.ts`),
      "import { it } from 'vitest';\n" +
        "it('waits', async () => { await new Promise((r) => setTimeout(r, 150_000)); }, 180_000);\n",
    );
  }
}

function listRun(shared) {
  const out = [];
  for (const e of readdirSync(shared)) {
    let inside = [];
    try {
      inside = readdirSync(join(shared, e));
    } catch {
      /* a file */
    }
    out.push(
      `${e.replace(/-[A-Za-z0-9]{6}$/, '-XXXXXX')} [${inside.map((i) => i.replace(/-[A-Za-z0-9]{6}$/, '-XXXXXX')).join(', ')}]`,
    );
  }
  return out.length ? out.join('; ') : 'nothing';
}

// The profiles inside the run folder(s) of `shared`: a run folder holds
// nothing else, so every entry of it counts, whatever the profile's name.
function profiles(shared) {
  let n = 0;
  for (const e of readdirSync(shared)) {
    if (!e.startsWith('nodalai-test-run-')) continue;
    try {
      n += readdirSync(join(shared, e)).length;
    } catch {
      /* removed meanwhile */
    }
  }
  return n;
}

function signal(variant, child) {
  const name = variant === 'term' ? 'SIGTERM' : 'SIGINT';
  try {
    // kill-by-pid: the group of a child held alive (its exit is awaited below).
    if (variant === 'group') process.kill(-child.pid, name);
    else child.kill(name);
    return true;
  } catch (err) {
    say(`${variant}: ${name} not delivered: ${String(err)}`);
    return false;
  }
}

async function measure(variant) {
  const shared = mkdtempSync(join(tmpdir(), `interrupt-${variant}-`));
  const env = { ...process.env, NODAL_TEST_SHARED_TMPDIR: shared, NO_COLOR: '1' };
  delete env.NODAL_VITEST_REPORT_DIR;
  delete env.NODAL_TEST_RUN_DIR;
  const child = spawn(
    process.execPath,
    [VITEST_BIN, 'run', '--root', FIXTURE, '--config', join(FIXTURE, 'vitest.config.ts')],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: variant === 'group',
    },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  let ended = null;
  const exited = new Promise((r) =>
    child.on('exit', (code, sig) => {
      ended = { code, signal: sig };
      r(ended);
    }),
  );
  const started = Date.now();
  while (ended === null && profiles(shared) < FILES && Date.now() - started < PROFILES_BOUND_MS)
    await sleep(200);
  if (ended !== null) {
    say(`${variant}: the run ended before the signal, code=${ended.code} signal=${ended.signal}`);
    say(`${variant}: after: ${listRun(shared)}`);
    say(`${variant}: run output, whole:\n${output}`);
    rmSync(shared, { recursive: true, force: true });
    return;
  }
  say(
    `${variant}: before the signal (${Date.now() - started} ms, ${profiles(shared)} of ${FILES} profiles): ${listRun(shared)}`,
  );
  signal(variant, child);
  const result = await Promise.race([exited, sleep(30_000).then(() => null)]);
  if (result === null) {
    say(`${variant}: the main process did not end within 30 s; stopped by SIGKILL`);
    try {
      // kill-by-pid: the group of a child held alive (its exit is awaited next).
      if (variant === 'group') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (err) {
      say(`${variant}: SIGKILL not delivered: ${String(err)}`);
    }
    await Promise.race([exited, sleep(10_000)]);
  } else {
    say(`${variant}: main process ended, code=${result.code} signal=${result.signal}`);
  }
  await sleep(3_000);
  say(`${variant}: after: ${listRun(shared)}`);
  say(
    `${variant}: run output tail: ${output.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`,
  );
  rmSync(shared, { recursive: true, force: true });
}

try {
  writeFixture();
  // The variants named on the command line, all three by default.
  const variants = process.argv.slice(2).length ? process.argv.slice(2) : ['main', 'group', 'term'];
  for (const variant of variants) {
    try {
      await measure(variant);
    } catch (err) {
      say(`${variant}: error: ${String(err)}`);
    }
  }
} catch (err) {
  say(`error: ${String(err)}`);
} finally {
  rmSync(FIXTURE, { recursive: true, force: true });
}
process.exit(0);
