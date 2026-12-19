// b-install.mjs — MEASUREMENT BRANCH ONLY (measure/1274-console).
// A temporary install home for the real `up --detach` of the measure, written
// as the signal test of the CLI writes one (`freshInstall` in
// up-stop-signals.pg.test.ts): its own ports on loopback, drawn free, and the
// secrets `init` would write. A profile folder of its own under it. Never
// throws and always exits 0: it prints what it wrote, or why it could not.

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

const home = process.argv[2];

/** A port the system gives as free on loopback, released before it is used. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

try {
  if (!home) throw new Error('no home folder given');
  mkdirSync(join(home, 'user'), { recursive: true });
  const ports = { postgres: await freePort(), runner: await freePort(), web: await freePort() };
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      ports,
      workerSecret: randomBytes(32).toString('hex'),
      serverActionsKey: randomBytes(32).toString('base64'),
      authSecret: randomBytes(32).toString('base64'),
      bind: 'loopback',
    }),
  );
  console.log(`INSTALL home=${home} ports=${JSON.stringify(ports)}`);
} catch (err) {
  console.log(`INSTALL NOT WRITTEN: ${err instanceof Error ? err.message : String(err)}`);
}
process.exit(0);
