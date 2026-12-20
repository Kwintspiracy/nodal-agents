// unfinished-command.hook.mjs — loaded by unfinished-command.test.ts with
// `--import`, in front of the REAL entry point (`src/index.ts`). It answers the
// one import `nodal-agents open` makes of its command module
// (`./commands/open.ts`, from index.ts) with unfinished-command.open.mjs, so
// that the command index.ts runs, through its own registration and its own
// `runCommand`, is one whose behaviour the test chooses. Nothing in the
// product knows about it.
import { registerHooks } from 'node:module';

const fixture = new URL('./unfinished-command.open.mjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './commands/open.ts' && context.parentURL?.endsWith('/src/index.ts')) {
      return { url: fixture, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
