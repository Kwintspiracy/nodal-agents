// Le projet rapide : il dit où est son dossier de run, puis il a fini.
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'vitest';

it('says where its run folder is, and ends', () => {
  const marks = process.env['PROJECTS_RUN_DIR_MARKS']!;
  writeFileSync(join(marks, 'fast.json'), JSON.stringify({ run: dirname(homedir()) }));
});
