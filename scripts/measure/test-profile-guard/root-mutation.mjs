// root-mutation.mjs — MEASURE ONLY (branch measure/test-profile-guard, never
// merged), in the root-refusal job. The ordinary account of
// apps/cli/src/tests/root-refusal-linux.test.ts given back THIS process's
// environment (`{ ...process.env, NODALAI_HOME: home }`, as before the fix):
// the file must go red. The lot step before it is the same file green. The
// file is written back from the text read before the mutation, whatever
// happens: git refuses the checkout in the container (exit 128). The account the lot created is
// deleted first (`userdel -r`, a throwaway container): `useradd` would refuse
// an existing one, and the file would go red for that reason instead. The
// line says whether the red comes with the EACCES of root's profile. Always
// exits 0: the line says whether it did what it should.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const say = (line) => console.log(`MEASURE root-refusal mutation ${line}`);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FILE = join(ROOT, 'apps', 'cli', 'src', 'tests', 'root-refusal-linux.test.ts');
const FROM = '            env: accountEnv(home),';
const TO = '            env: { ...process.env, NODALAI_HOME: home },';

let text = null;
try {
  text = readFileSync(FILE, 'utf8');
  if (!text.includes(FROM)) {
    say('not run: MUTATION_ANCHOR_MISSING');
  } else {
    try {
      execFileSync('userdel', ['-r', 'nodalprobe'], { stdio: 'ignore' });
      say('account of the lot deleted');
    } catch {
      say('no account of the lot to delete');
    }
    writeFileSync(
      FILE,
      text.replace(FROM, () => TO),
    );
    const r = spawnSync(
      'pnpm',
      [
        '--filter',
        'nodal-agents',
        'exec',
        'vitest',
        'run',
        'src/tests/root-refusal-linux.test.ts',
        '--reporter=verbose',
      ],
      { cwd: ROOT, encoding: 'utf8', timeout: 15 * 60_000 },
    );
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    process.stdout.write(output);
    const red = r.status !== 0;
    const eacces = /EACCES/.test(output);
    say(
      `exit ${r.status} -> ${red ? 'RED' : 'GREEN'}, EACCES in the output: ${eacces}, expected RED with EACCES: ${red && eacces ? 'AS EXPECTED' : 'NOT AS EXPECTED'}`,
    );
  }
} catch (err) {
  say(`error: ${String(err)}`);
} finally {
  if (text === null) {
    say('nothing to restore: the file was never read');
  } else {
    writeFileSync(FILE, text);
    say(
      `restored: ${readFileSync(FILE, 'utf8') === text ? 'same text as before' : 'NOT the text read before'}`,
    );
  }
}
process.exit(0);
