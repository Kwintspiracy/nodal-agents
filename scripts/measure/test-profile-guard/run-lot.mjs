// run-lot.mjs — MEASURE ONLY (branch measure/test-profile-guard, never merged).
//
// Runs one CI lot exactly as its workflow line says (`LOT_COMMAND`, through the
// shell, like a `run:` step), streams its output to the job log and to
// `<RUNNER_TEMP>/measure/<label>.log`, and records around it: its duration,
// its exit code, and the entries of the runner's temporary directory (the one
// the tests' `os.tmpdir()` is) before and after. Always exits 0: the measure is
// green by construction; summary.mjs reads what this wrote.
//
//   LOT_COMMAND='pnpm exec turbo run test ...' node run-lot.mjs <label>
//
// THE RENDERER, around packages-2 and its copies only. render.test.ts's case "after a
// time-out" went red twice in that lot under Windows, under turbo's load. A
// sampler (render-sampler.mjs) lists the renderer's processes once a second
// for the whole lot, and prints them only when render.test.ts is not
// "passed" in page-render's report file (the case is red exactly when it
// takes more than its 34,000 ms): then, for every renderer profile, which
// processes carried it, of which `--type=`, with which parent, from when to
// when. It is stopped by its pid when the lot ends, and on its own if this
// process is gone first (the step cut by its bound).

import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printProfiles, startSampler, timeline } from './render-sampler.mjs';

const label = process.argv[2];
const command = process.env['LOT_COMMAND'];
const out = join(process.env['RUNNER_TEMP'] ?? tmpdir(), 'measure');
mkdirSync(out, { recursive: true });

function entries() {
  try {
    return readdirSync(tmpdir());
  } catch (err) {
    return [`<unreadable: ${String(err)}>`];
  }
}

const record = { label, command, tmpdir: tmpdir(), before: entries() };
if (!label || !command) {
  record.error = 'run-lot.mjs needs a label argument and LOT_COMMAND';
  writeFileSync(join(out, `${label ?? 'unnamed'}.json`), JSON.stringify(record));
  console.log(`MEASURE ${label} not run: ${record.error}`);
  process.exit(0);
}

const log = createWriteStream(join(out, `${label}.log`));
// packages-2 and its copies (packages-2-copy-N, the packages-2-copies job).
const SAMPLED = label.startsWith('packages-2');
const sampler = SAMPLED ? startSampler(out, 70) : null;
if (SAMPLED && sampler === null)
  console.log(`MEASURE ${label} render sampler not run: Windows only`);
const started = Date.now();
const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    process.stdout.write(chunk);
    log.write(chunk);
  });
}
child.on('error', (err) => {
  record.spawnError = String(err);
});
child.on('close', (code, signal) => {
  record.durationMs = Date.now() - started;
  record.exitCode = code;
  record.signal = signal;
  record.after = entries();
  log.end(async () => {
    writeFileSync(join(out, `${label}.json`), JSON.stringify(record));
    if (sampler !== null) {
      // A second and a half more: what outlives the lot.
      await new Promise((r) => setTimeout(r, 1_500));
      await sampler.stop();
      renderVerdict(sampler.lines);
    }
    process.exit(0);
  });
});

/** render.test.ts's state in page-render's report file, and the profiles if it is not "passed". */
function renderVerdict(lines) {
  const say = (line) => console.log(`MEASURE ${label} render ${line}`);
  const tl = timeline(lines, started);
  say(`sampler: ${tl.ticks} samples, ${tl.byProfile.size} renderer profile(s) seen`);
  const dir = process.env['NODAL_VITEST_REPORT_DIR'];
  const file = dir ? join(dir, 'packages__page-render.vitest-report.json') : null;
  let state = 'no report file';
  if (file !== null && existsSync(file)) {
    try {
      const report = JSON.parse(readFileSync(file, 'utf8'));
      const entry = (report.files ?? []).find((f) =>
        String(f.file).endsWith('tests/render.test.ts'),
      );
      state = entry
        ? `${entry.state} in ${entry.durationMs} ms (${JSON.stringify(entry.tests)})`
        : 'not in the report';
    } catch (err) {
      state = `report unreadable: ${String(err)}`;
    }
  }
  const passed = state.startsWith('passed ');
  say(`render.test.ts: ${state}; profiles ${passed ? 'not printed (passed)' : 'printed'}`);
  if (passed) return;
  let text = '';
  try {
    text = readFileSync(join(out, `${label}.log`), 'utf8');
  } catch {
    text = '';
  }
  for (const l of text
    .split(/\r?\n/)
    .filter((l) =>
      /after a time-out|less than or equal to 34000|TEST_PROFILE_NOT_REMOVED|TEST_RUN_NOT_REMOVED|MEASURE render-stop/.test(
        l,
      ),
    )) {
    say(`log: ${l.trim().slice(0, 300)}`);
  }
  printProfiles(say, 'sampler', tl, "the lot's start");
}
