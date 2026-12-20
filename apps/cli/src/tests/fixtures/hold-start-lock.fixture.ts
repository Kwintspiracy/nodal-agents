// hold-start-lock.fixture.ts — a process that takes the start lock of a Nodal
// folder, with the real OS probes, and then:
//   hold  stays alive until it is killed (never releases it itself),
//   exit  leaves through process.exit without calling release().
//
// argv: <dir> <hold|exit>. Prints `HELD <pid>` once the lock is taken, or
// `REFUSED <code>` when it could not take it.
//
// Its own mark is read first, asked again while the reading does not answer in
// time (#1330): the process keeps it once read, and the lock then writes it.

import { untilAnswered } from '@nodal-agents/test-kit';
import { ownBirthMark } from '@nodal-agents/shared/owned-lock';
import { acquireStartLock, StartLockError } from '../../lib/start-lock.ts';

const [dir, mode] = process.argv.slice(2);
if (dir === undefined || (mode !== 'hold' && mode !== 'exit')) {
  process.stderr.write('usage: hold-start-lock.fixture.ts <dir> <hold|exit>\n');
  process.exit(2);
}

await untilAnswered(
  'the own mark of the holder',
  () => ownBirthMark(),
  (m) => m === null,
  30_000,
);
try {
  await acquireStartLock('fixture', { dir });
} catch (err) {
  process.stdout.write(`REFUSED ${err instanceof StartLockError ? err.code : String(err)}\n`);
  process.exit(3);
}
process.stdout.write(`HELD ${process.pid}\n`);
if (mode === 'exit') process.exit(0);
setInterval(() => undefined, 1 << 30);
