// mcp-launcher.mjs — an INTERMEDIARY in front of a real MCP server, the way
// `npx` (a `.cmd` on Windows: cmd.exe, then npx-cli, then the server's node)
// or `uvx` stand in front of most of them (#750).
//
// It starts the fixture server as its child, sharing its own stdin/stdout (the
// server speaks to Nodal through it), and stays alive as long as the server
// does. The server, in turn, has a background helper DETACHED from it, the way
// a server that starts a worker would. Both pids are written down:
//   argv[2]  the file that receives the server's pid
//   argv[3]  the file that receives the helper's pid
// What Nodal holds directly is only this launcher.
//
// Each pid file is created empty and receives its pid 300 ms later (#1278):
// the worst instant of a `writeFileSync` (the file exists, nothing is written
// yet) made certain, so that the test proves its reader on it at every run.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('./mcp-stdio-server.mjs', import.meta.url));
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  detached: true,
  stdio: 'ignore',
});
helper.unref();
const writeLate = (file, pid) => {
  writeFileSync(file, '');
  setTimeout(() => writeFileSync(file, String(pid)), 300);
};
writeLate(process.argv[3], helper.pid);
const child = spawn(process.execPath, [server], { stdio: 'inherit' });
writeLate(process.argv[2], child.pid);
child.on('exit', (code) => process.exit(code ?? 0));
