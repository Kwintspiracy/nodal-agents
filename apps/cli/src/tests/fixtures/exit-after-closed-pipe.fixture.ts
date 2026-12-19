// exit-after-closed-pipe.fixture.ts — run by exit-after-closed-pipe.test.ts.
// It says it is ready (what its runtime writes at start is behind it); once
// told on stdin, after the test has closed the reading end of its stdout and
// stderr, it ends as `up`'s shutdown ends: a report line on stderr, a line on
// stdout, then `exitAfterWrites(0)`.
import { exitAfterWrites, writeTolerant } from '../../lib/exit-after-writes.ts';

process.stdin.once('data', () => {
  writeTolerant(process.stderr, 'DATABASE_LEFT_RUNNING a report line\n');
  console.log('a last line');
  void exitAfterWrites(0);
});
process.stdout.write('READY\n');
