// config-writer.fixture.ts — a writer of config.json that stops for good just
// before its rename: its whole new file is staged, the lock is held. Prints
// `STAGED <pid>` there, and waits to be killed.
//
// argv: <config.json path>

import { updateNodalConfig } from '@nodal-agents/shared/nodal-config-file';

const [file] = process.argv.slice(2);
if (file === undefined) {
  process.stderr.write('usage: config-writer.fixture.ts <config.json>\n');
  process.exit(2);
}

await updateNodalConfig(file, (current) => ({ ...current, postgresPassword: 'n'.repeat(32) }), {
  beforeRename: () => {
    process.stdout.write(`STAGED ${process.pid}\n`);
    return new Promise<void>(() => undefined);
  },
});
