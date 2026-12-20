// mutate-1324.mjs (measure branch only), in the runner's tree, never pushed.
// Each mutation starts from the file as checked out (kept aside on the first
// call), so that one mutation is measured at a time.
//   continuations: the name is read without removing line continuations;
//   brackets:      `$[` removed from the forms the check looks for;
//   check:         the check of the name before the shell is asked removed.
// Says whether the text was found; exits 0 either way (the summary reads it).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = 'apps/cli/src/lib/postgres-launch.ts';
const pristine = `${file}.measure-pristine`;
if (!existsSync(pristine)) copyFileSync(file, pristine);
const which = process.argv[2];
const mutations = {
  continuations: ["    const read = text.replace(/\\\\\\n/g, '');", '    const read = text;'],
  brackets: [
    'return /`|\\$\\(|\\$\\{|\\$\\[|"/.test(read);',
    'return /`|\\$\\(|\\$\\{|"/.test(read);',
  ],
  check: [
    '  if (shellWouldRunFrom(bin, process.platform, env)) throw folderRewritten(bin);',
    '  // measure: the check is removed here',
  ],
};
const [from, to] = mutations[which] ?? ['', ''];
const text = readFileSync(pristine, 'utf8');
const found = from !== '' && text.includes(from);
writeFileSync(file, found ? text.replace(from, to) : text);
console.log(`MEASURE mutation ${String(which)} applied=${String(found)}`);
