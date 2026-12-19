// mutate-1324.mjs (measure branch only): removes the check that refuses, before
// the shell is asked, a folder name that would make it run a command, so that
// the probe files can show their witness cases go red without it. Says
// whether the line was found; exits 0 either way (the summary reads it).
import { readFileSync, writeFileSync } from 'node:fs';

const file = 'apps/cli/src/lib/postgres-launch.ts';
const line = '  if (shellWouldRunFrom(bin, process.platform, env)) throw rewritten();';
const text = readFileSync(file, 'utf8');
writeFileSync(file, text.replace(line, '  // measure: the check is removed here'));
console.log(`MEASURE mutation applied=${String(text.includes(line))}`);
