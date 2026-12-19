// update.ts — nodal-agents update command.
//
// Sequence:
//  1. Read installed version + fetch latest from npm.
//  2. If already on latest → print notice, return.
//  3. Otherwise: runDown() (best-effort), npm install -g nodal-agents@latest,
//     then optionally restart with `nodal-agents up --detach`, awaited.
//
// FAIL LOUD invariant: permission errors and npm-not-found are reported with
// actionable messages and the process exits non-zero. No silent fallbacks.

import chalk from 'chalk';
import { execa } from 'execa';
import { getInstalledVersion, getLatestVersion } from '../lib/version.ts';
import { runDown } from './down.ts';

export interface UpdateOptions {
  /**
   * When true, skip the automatic `nodal-agents up` after the install.
   * The user is told to run it manually.
   */
  noRestart?: boolean;
}

export async function runUpdate(opts: UpdateOptions = {}): Promise<void> {
  // ── 1. Resolve versions ────────────────────────────────────────────────────

  const installed = getInstalledVersion();
  const latest = await getLatestVersion();

  if (latest === null) {
    // Registry unreachable — fail loud: the user should know the check failed
    // rather than silently proceed (invariant #4 — no silent fallbacks).
    console.log(
      chalk.yellow(
        'Could not reach the npm registry to check for the latest version ' +
          '(offline or npm not in PATH).',
      ),
    );
    console.log(
      chalk.yellow(
        'To update manually, run: npm install -g nodal-agents@latest && nodal-agents up',
      ),
    );
    process.exit(1);
  }

  // ── 2. Already up to date ──────────────────────────────────────────────────

  if (installed === latest) {
    console.log(chalk.green(`  ✓ Already on the latest version (${installed})`));
    return;
  }

  // ── 3. Announce the update ─────────────────────────────────────────────────

  console.log(chalk.cyan(`  ↑ Updating ${installed} → ${latest}`));

  // ── 4. Stop services (best-effort — important on Windows to release handles
  //       before npm rewrites the global package, see plan 4.1 note on EPERM) ─

  console.log(chalk.gray('  Stopping services…'));
  try {
    await runDown();
  } catch {
    // best-effort — keep going even if some process refused to stop
  }

  // ── 5. Install ─────────────────────────────────────────────────────────────

  console.log(chalk.gray('  Installing nodal-agents@latest…'));
  try {
    await execa('npm', ['install', '-g', 'nodal-agents@latest'], { stdio: 'inherit' });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const message = err instanceof Error ? err.message : String(err);

    if (code === 'ENOENT' || message.includes('ENOENT')) {
      // npm is not on PATH — give a concrete fix.
      console.error(
        chalk.red(
          '\n  ✗ npm not found in PATH.\n' +
            '  Make sure Node.js is installed and `npm` is on your PATH,\n' +
            '  then re-run `nodal-agents update`.',
        ),
      );
      process.exit(1);
    }

    if (
      code === 'EACCES' ||
      message.toLowerCase().includes('permission') ||
      message.includes('EACCES')
    ) {
      // Insufficient permissions — actionable message for the user.
      console.error(
        chalk.red(
          '\n  ✗ Permission denied while installing.\n' +
            '  Run the command with elevated privileges:\n' +
            (process.platform === 'win32'
              ? '    Run your terminal as Administrator, then retry `nodal-agents update`.'
              : '    sudo nodal-agents update'),
        ),
      );
      process.exit(1);
    }

    // Unknown error — re-throw to let the top-level handler print and exit 1.
    throw err;
  }

  console.log(chalk.green('  ✓ nodal-agents updated.'));

  // ── 6. Restart ─────────────────────────────────────────────────────────────

  if (opts.noRestart) {
    console.log(chalk.cyan('  Run `nodal-agents up` to start the updated stack.'));
    return;
  }

  console.log(chalk.gray('  Starting the updated services…'));
  const restart = await runDetachedUp();
  if (restart.failed) {
    console.error(
      chalk.red(
        `\n  ✗ The updated services did not start: ${restart.shortMessage}\n` +
          '  Run `nodal-agents up` to start them and see why.',
      ),
    );
    process.exit(1);
  }

  console.log(chalk.green(`  ✓ Updated to ${latest}. Services running in the background.`));
}

/**
 * `nodal-agents up --detach` of the global shim on PATH (after an update, the
 * cli.js npm just wrote), run to its end: it starts the services through
 * `startOutliving`, waits for them to be healthy and returns. Its output is
 * the user's; its exit code says whether the stack is up.
 */
export function runDetachedUp() {
  return execa('nodal-agents', ['up', '--detach'], {
    stdio: 'inherit',
    // The PATH-resolved `.cmd` shim needs a shell on Windows.
    shell: process.platform === 'win32',
    // Started by a program with no console (a scheduled task, a service),
    // cmd.exe gets a console of its own: hidden. With a console, it shares it.
    windowsHide: true,
    reject: false,
  });
}
