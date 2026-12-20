// hold-owned-lock.fixture.ts — a real process that takes a lock itself, with
// the real OS probes, and holds it until it is killed. It writes its OWN birth
// mark (ownBirthMarkSync), the one a holder writes in production. That mark is
// read first, asked again while the reading does not answer in time (#1330):
// the process keeps it once read, and the lock it takes then writes it.
import { untilAnswered } from '@nodal-agents/test-kit';
import { ownBirthMarkSync, takeOwnedLockSync } from '../../owned-lock';

const path = process.argv[2];
if (path === undefined) throw new Error('usage: hold-owned-lock.fixture.ts <lock path>');
await untilAnswered(
  'the own mark of the holder',
  () => ownBirthMarkSync(),
  (m) => m === null,
  30_000,
);
takeOwnedLockSync(path, { purpose: 'a real holder' });
process.stdout.write('held\n');
setInterval(() => {}, 1 << 30);
