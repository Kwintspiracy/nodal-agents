// unfinished-command.open.mjs — stands for `./commands/open.ts` in the runs of
// unfinished-command.test.ts (see unfinished-command.hook.mjs). What it does is
// read from UNFINISHED_COMMAND_FIXTURE:
//   · `never`: awaits a promise nothing will ever settle, holding nothing in
//     the event loop: a command that cannot finish;
//   · `throws`: fails with an error;
//   · a number: returns it, as `runOpen` returns its exit code.

export async function runOpen() {
  const mode = process.env['UNFINISHED_COMMAND_FIXTURE'];
  process.stdout.write(`FIXTURE ${mode}\n`);
  if (mode === 'never') await new Promise(() => {});
  if (mode === 'throws') throw new Error('the fixture command failed');
  return Number(mode);
}
