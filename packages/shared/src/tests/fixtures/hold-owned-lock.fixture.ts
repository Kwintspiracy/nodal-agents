// hold-owned-lock.fixture.ts — a real process that takes a lock itself, with
// the real OS probes, and holds it until it is killed. It writes its OWN birth
// mark (ownBirthMarkSync), the one a holder writes in production.
import { takeOwnedLockSync } from '../../owned-lock';

const path = process.argv[2];
if (path === undefined) throw new Error('usage: hold-owned-lock.fixture.ts <lock path>');
takeOwnedLockSync(path, { purpose: 'a real holder' });
process.stdout.write('held\n');
setInterval(() => {}, 1 << 30);
