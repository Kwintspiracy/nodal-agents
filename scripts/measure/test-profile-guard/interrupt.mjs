// interrupt.mjs — measure only (measure/test-profile-guard), Linux. What a run
// interrupted by Ctrl+C leaves in the run's temporary directory.
//
// A vitest run of three files that wait, merging the shared base, is started;
// once its workers hold their profiles, it receives SIGINT, two ways:
//   main   SIGINT to vitest's main process alone;
//   group  SIGINT to its whole process group, as a terminal's Ctrl+C does (the
//          run is started in a group of its own for that, and only that group
//          is signalled).
// Then, once the main process is gone and 3 s have passed, the run's temporary
// directory is listed: the run folder, and the profiles in it. Always exits 0.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const say = (line) => console.log(`MEASURE interrupt ${line}`);
const FIXTURE = join('packages', 'test-kit', 'src', 'tests', 'fixtures', 'interrupt-measure');
const VITEST_BIN = join(
  dirname(
    createRequire(join(process.cwd(), 'packages', 'test-kit', 'package.json')).resolve(
      'vitest/package.json',
    ),
  ),
  'vitest.mjs',
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeFixture() {
  mkdirSync(FIXTURE, { recursive: true });
  writeFileSync(
    join(FIXTURE, 'vitest.config.ts'),
    "import { defineConfig, mergeConfig } from 'vitest/config';\n" +
      "import { baseConfig } from '../../../../../../vitest.base.ts';\n" +
      "export default mergeConfig(baseConfig, defineConfig({ test: { include: ['*.fixture.ts'] } }));\n",
  );
  for (const n of [1, 2, 3]) {
    writeFileSync(
      join(FIXTURE, `wait${n}.fixture.ts`),
      "import { it } from 'vitest';\n" +
        "it('waits', async () => { await new Promise((r) => setTimeout(r, 60_000)); }, 90_000);\n",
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
      detached: variant === 'group',
    },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  await sleep(10_000);
  say(`${variant}: before the signal: ${listRun(shared)}`);
  // kill-by-pid: the group of a child held alive (its exit is awaited below).
  if (variant === 'group') process.kill(-child.pid, 'SIGINT');
  else child.kill('SIGINT');
  const result = await Promise.race([exited, sleep(30_000).then(() => null)]);
  if (result === null) {
    say(`${variant}: the main process did not end within 30 s; stopped by SIGKILL`);
    // kill-by-pid: the group of a child held alive (its exit is awaited next).
    if (variant === 'group') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
    await exited;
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
  for (const variant of ['main', 'group']) await measure(variant);
} catch (err) {
  say(`error: ${String(err)}`);
} finally {
  rmSync(FIXTURE, { recursive: true, force: true });
}
process.exit(0);
