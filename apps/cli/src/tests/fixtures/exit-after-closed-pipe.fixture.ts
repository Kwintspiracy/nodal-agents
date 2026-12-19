// exit-after-closed-pipe.fixture.ts — run by exit-after-closed-pipe.test.ts.
// It says it is ready (what its runtime writes at start is behind it). Once
// told on stdin, after the test has closed the reading end of its stdout and
// stderr, it ends in the order `up`'s shutdown ends: both streams' errors
// absorbed, a line on stdout ("Stopping…"), a wait (the shutdown waits for the
// database), the report line on stderr, the last line on stdout, then
// `exitAfterWrites(0)`.
import { absorbWriteErrors, exitAfterWrites, writeTolerant } from '../../lib/exit-after-writes.ts';

process.stdin.once('data', () => {
  absorbWriteErrors(process.stdout);
  absorbWriteErrors(process.stderr);
  console.log('Stopping…');
  setTimeout(() => {
    writeTolerant(process.stderr, 'DATABASE_LEFT_RUNNING a report line\n');
    console.log('a last line');
    void exitAfterWrites(0);
  }, 300);
});
process.stdout.write('READY\n');
