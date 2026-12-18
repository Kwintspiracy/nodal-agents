// hold-start-lock.fixture.ts — a process that takes the start lock of a Nodal
// folder, with the real OS probes, and then:
//   hold  stays alive until it is killed (never releases it itself),
//   exit  leaves through process.exit without calling release().
//
// argv: <dir> <hold|exit>. The folder is the one NODALAI_HOME names, which
// the test sets to <dir>; the real permission reader makes it private first.
// Prints `HELD <pid>` once the lock is taken, or `REFUSED <code>` when it
// could not take it.

import { acquireStartLock, StartLockError } from '../../lib/start-lock.ts';

const [dir, mode] = process.argv.slice(2);
if (dir === undefined || (mode !== 'hold' && mode !== 'exit')) {
  process.stderr.write('usage: hold-start-lock.fixture.ts <dir> <hold|exit>\n');
  process.exit(2);
}

try {
  await acquireStartLock('fixture', { env: { NODALAI_HOME: dir } });
} catch (err) {
  process.stdout.write(`REFUSED ${err instanceof StartLockError ? err.code : String(err)}\n`);
  process.exit(3);
}
process.stdout.write(`HELD ${process.pid}\n`);
if (mode === 'exit') process.exit(0);
setInterval(() => undefined, 1 << 30);
