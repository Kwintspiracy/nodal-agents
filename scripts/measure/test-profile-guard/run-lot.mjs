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

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  log.end(() => {
    writeFileSync(join(out, `${label}.json`), JSON.stringify(record));
    process.exit(0);
  });
});
