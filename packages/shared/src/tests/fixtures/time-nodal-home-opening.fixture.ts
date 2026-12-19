// time-nodal-home-opening.fixture.ts — one opening of a Nodal folder, as the
// CLI opens it (its own folders created when missing), in a process of its own:
// prints its duration and the number of Windows PowerShell and icacls.exe calls
// it made, as one JSON line. Run by nodal-instances.test.ts (the measure of
// #1217).
//
// Usage: node --import tsx time-nodal-home-opening.fixture.ts <home> <user home>

import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process') as typeof import('node:child_process');
const real = childProcess.execFileSync;
let powershell = 0;
let icacls = 0;
// Counted at the boundary, then passed through: the opening runs for real.
childProcess.execFileSync = ((file: string, ...rest: unknown[]) => {
  if (/powershell\.exe$/i.test(String(file))) powershell += 1;
  if (/icacls\.exe$/i.test(String(file))) icacls += 1;
  return (real as (...a: unknown[]) => unknown)(file, ...rest);
}) as typeof real;
syncBuiltinESMExports();

const [home, userHome] = process.argv.slice(2);
if (home === undefined || userHome === undefined) {
  throw new Error('usage: time-nodal-home-opening.fixture.ts <home> <user home>');
}
const { openNodalHome } = await import('../../nodal-instances');
const started = performance.now();
openNodalHome({ NODALAI_HOME: home }, userHome, undefined, { create: ['pg-data', 'logs', 'pids'] });
process.stdout.write(
  `${JSON.stringify({ ms: Math.round(performance.now() - started), powershell, icacls })}\n`,
);
