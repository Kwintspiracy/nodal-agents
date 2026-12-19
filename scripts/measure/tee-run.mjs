#!/usr/bin/env node
// tee-run.mjs — THROWAWAY (measure/1217-gate, never merged). Run a command,
// print what it writes as it writes it and keep a copy in a log file, then
// exit with the command's own exit code, said on the last line. The step that
// runs it carries `continue-on-error`: its outcome is the command's, the job
// stays green, and the summary step reads the log.
//
// Usage: node scripts/measure/tee-run.mjs <log> <program> [args...]
// `pnpm` is started through cmd.exe on Windows (it is a .cmd there); every
// other program is started directly, its arguments passed as given.

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

const [log, program, ...args] = process.argv.slice(2);
if (log === undefined || program === undefined) {
  console.error('usage: node scripts/measure/tee-run.mjs <log> <program> [args...]');
  process.exit(2);
}
const out = createWriteStream(log, { flags: 'a' });
const viaCmd = process.platform === 'win32' && program === 'pnpm';
const child = viaCmd
  ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"pnpm ${args.join(' ')}"`], {
      windowsVerbatimArguments: true,
      windowsHide: true,
    })
  : spawn(program, args, { windowsHide: true });
const started = Date.now();
for (const [from, to] of [
  [child.stdout, process.stdout],
  [child.stderr, process.stderr],
]) {
  from.on('data', (chunk) => {
    to.write(chunk);
    out.write(chunk);
  });
}
child.on('error', (err) => {
  const line = `TEE-RUN could not start ${program}: ${err.message}\n`;
  process.stderr.write(line);
  out.write(line, () => process.exit(1));
});
child.on('close', (code, signal) => {
  const line = `TEE-RUN ${program} ended: ${code === null ? `signal ${signal}` : `exit ${code}`}, ${Math.round((Date.now() - started) / 1000)} s\n`;
  process.stdout.write(line);
  out.end(line, () => process.exit(code ?? 1));
});
