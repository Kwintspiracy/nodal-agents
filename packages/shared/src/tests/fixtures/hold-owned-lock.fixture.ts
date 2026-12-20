// hold-owned-lock.fixture.ts — a real process that takes a lock itself, with
// the real OS probes, and holds it until it is killed. It writes its OWN birth
// mark (ownBirthMarkSync), the one a holder writes in production. That mark is
// read first, asked again while the reading does not answer in time (#1330):
// the process keeps it once read, and the lock it takes then writes it. Its
// budget is the case's to give (argv), part of the case's one addition.
import { untilAnswered } from '@nodal-agents/test-kit';
import { ownBirthMarkSync, takeOwnedLockSync } from '../../owned-lock';

const [path, budget] = process.argv.slice(2);
const budgetMs = Number(budget);
if (path === undefined || !Number.isInteger(budgetMs) || budgetMs <= 0) {
  throw new Error('usage: hold-owned-lock.fixture.ts <lock path> <budget ms>');
}
await untilAnswered(
  'the own mark of the holder',
  () => ownBirthMarkSync(),
  (m) => m === null,
  budgetMs,
);
takeOwnedLockSync(path, { purpose: 'a real holder' });
process.stdout.write('held\n');
setInterval(() => {}, 1 << 30);
