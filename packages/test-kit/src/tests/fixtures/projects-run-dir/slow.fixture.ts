// Le projet lent : il attend que le projet rapide ait FINI, laisse au run le
// temps de retirer quoi que ce soit, puis vérifie que les deux dossiers de run
// sont encore là et que son profil sert encore.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

it('still has every run folder once the other project is over', async () => {
  const marks = process.env['PROJECTS_RUN_DIR_MARKS']!;
  const fast = join(marks, 'fast.json');
  const deadline = Date.now() + 20_000;
  while (!existsSync(fast)) {
    if (Date.now() > deadline)
      throw new Error('PROJECTS_FAST_NEVER_RAN: the fast project did not run beside this one');
    await new Promise((r) => setTimeout(r, 50));
  }
  // The fast project's file is over; its worker and its project end now.
  await new Promise((r) => setTimeout(r, 2_000));
  const { run: fastRun } = JSON.parse(readFileSync(fast, 'utf8')) as { run: string };
  expect(existsSync(fastRun), `the fast project's run folder ${fastRun}`).toBe(true);
  expect(existsSync(dirname(homedir())), "this file's run folder").toBe(true);
  writeFileSync(join(tmpdir(), 'still-usable.txt'), 'yes');
  writeFileSync(join(marks, 'slow.json'), JSON.stringify({ run: dirname(homedir()) }));
});
