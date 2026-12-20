// mutate-1324.mjs (measure branch only), in the runner's tree, never pushed.
//   check:    removes the check of the name before the shell is asked;
//   brackets: removes `$[` from the forms that check looks for.
// Says whether the text was found; exits 0 either way (the summary reads it).
import { readFileSync, writeFileSync } from 'node:fs';

const file = 'apps/cli/src/lib/postgres-launch.ts';
const which = process.argv[2];
const mutations = {
  check: [
    '  if (shellWouldRunFrom(bin, process.platform, env)) throw folderRewritten(bin);',
    '  // measure: the check is removed here',
  ],
  brackets: [
    'return /`|\\$\\(|\\$\\{|\\$\\[|"/.test(text);',
    'return /`|\\$\\(|\\$\\{|"/.test(text);',
  ],
};
const [from, to] = mutations[which] ?? ['', ''];
const text = readFileSync(file, 'utf8');
const found = from !== '' && text.includes(from);
if (found) writeFileSync(file, text.replace(from, to));
console.log(`MEASURE mutation ${String(which)} applied=${String(found)}`);
