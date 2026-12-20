// unfinished-command.test.ts — no command of the CLI ends with 0 because
// nothing was left to wait for while it had not finished (issue #1281).
//
// The REAL entry point (`src/index.ts`, through tsx) runs in a child process,
// hidden, in a temporary home and user profile. What is asserted is what a
// script or a supervisor sees: the exit code, the lines, and what was written.
//
// Two kinds of runs:
//   - `open` with its command module replaced by a resolve hook loaded in
//     front of the entry point (fixtures/unfinished-command.hook.mjs): index.ts
//     registers it, runs it through `runCommand` and ends as it would for any
//     command. The test chooses what it does: never settle, fail, or give a
//     code;
//   - real commands, untouched, in the forms whose exit this changes: `reset`
//     and `init` whose question gets an input already closed (a script, a
//     supervisor: no terminal), and `logs <service>`, whose follow must NOT be
//     taken for an unfinished command while its watch lives.
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { unfinishedCommandLine } from '../lib/run-command.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(HERE, '..', '..');
// `--import` takes a URL: a Windows path (D:\…) is not one.
const HOOK = pathToFileURL(join(HERE, 'fixtures', 'unfinished-command.hook.mjs')).href;
const home = mkdtempSync(join(tmpdir(), 'nodal-unfinished-command-'));

afterAll(() => rmSync(home, { recursive: true, force: true }));

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

let homes = 0;

/** A fresh Nodal folder and user profile for one run. */
function freshHome(): { nodal: string; env: NodeJS.ProcessEnv } {
  const base = join(home, String(++homes));
  const nodal = join(base, 'nodal');
  mkdirSync(nodal, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NODALAI_')) env[k] = v;
  env['NODALAI_HOME'] = nodal;
  env['USERPROFILE'] = join(base, 'user');
  env['HOME'] = join(base, 'user');
  env['TURBO_CONFIG_DIR_PATH'] = join(base, 'turbo');
  return { nodal, env };
}

/** `nodal-agents <args>` until it exits, its standard input already closed. */
async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  imports: readonly string[] = [],
): Promise<Ended> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', ...imports.flatMap((i) => ['--import', i]), 'src/index.ts', ...args],
    { cwd: CLI_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
  child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
  // A bound on a case that goes wrong, never what decides one. Stopped
  // through the handle we hold.
  const bound = setTimeout(() => child.kill('SIGKILL'), 60_000);
  try {
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => child.once('exit', (c, s) => resolve({ code: c, signal: s })));
    return { code, signal, stdout, stderr };
  } finally {
    clearTimeout(bound);
  }
}

/** `nodal-agents open`, its command module being the fixture in `mode`. */
async function runOpen(mode: string): Promise<Ended> {
  const { env } = freshHome();
  env['UNFINISHED_COMMAND_FIXTURE'] = mode;
  return runCli(['open'], env, [HOOK]);
}

/** Lines of `text`, without colour codes. */
const lines = (text: string): string[] =>
  text
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .filter((l) => l !== '');

/**
 * The lines of standard error the CLI said (`Error: …`). A warning of the
 * runtime about the resolve hook itself, on the versions that print one, is
 * not the CLI's and is left out.
 */
const errorLines = (text: string): string[] => lines(text).filter((l) => l.startsWith('Error:'));

describe('a command of the CLI that cannot finish @cap:installer-et-demarrer/moteur', () => {
  it('ends with 1, and its last line says which command did not finish', async () => {
    const run = await runOpen('never');
    // The fixture ran: the command was reached, through index.ts.
    expect(lines(run.stdout), run.stderr).toEqual(['FIXTURE never']);
    expect({ code: run.code, signal: run.signal, said: errorLines(run.stderr) }).toEqual({
      code: 1,
      signal: null,
      said: [`Error: ${unfinishedCommandLine('open')}`],
    });
    expect(lines(run.stderr).at(-1)).toBe(`Error: ${unfinishedCommandLine('open')}`);
    expect(unfinishedCommandLine('open')).toMatch(/^nodal-agents open did not finish: /);
  }, 90_000);

  it('a command that finishes keeps the exit code it gives, and nothing more is said', async () => {
    const run = await runOpen('3');
    expect(lines(run.stdout), run.stderr).toEqual(['FIXTURE 3']);
    expect({ code: run.code, signal: run.signal, said: errorLines(run.stderr) }).toEqual({
      code: 3,
      signal: null,
      said: [],
    });
  }, 90_000);

  it('a command that finishes with 0 ends with 0', async () => {
    const run = await runOpen('0');
    expect({ code: run.code, said: errorLines(run.stderr) }).toEqual({ code: 0, said: [] });
  }, 90_000);

  it('a command that fails says its error and ends with 1', async () => {
    const run = await runOpen('throws');
    expect({ code: run.code, signal: run.signal, said: errorLines(run.stderr) }).toEqual({
      code: 1,
      signal: null,
      said: ['Error: the fixture command failed'],
    });
  }, 90_000);
});

describe('the commands whose exit this changes @cap:installer-et-demarrer/moteur', () => {
  it('`reset` whose question gets no answer (input closed): 1 and the line, and nothing deleted', async () => {
    const { nodal, env } = freshHome();
    writeFileSync(join(nodal, 'kept.txt'), 'kept');
    const run = await runCli(['reset'], env);
    expect({ code: run.code, said: errorLines(run.stderr) }, run.stdout).toEqual({
      code: 1,
      said: [`Error: ${unfinishedCommandLine('reset')}`],
    });
    // It asked, and did nothing: the folder is as it was.
    expect(lines(run.stdout).join(' ')).toContain('Are you sure?');
    expect(readdirSync(nodal)).toEqual(['kept.txt']);
  }, 90_000);

  it('`init` whose question gets no answer (input closed): 1 and the line, and no config written', async () => {
    const { nodal, env } = freshHome();
    const run = await runCli(['init'], env);
    expect({ code: run.code, said: errorLines(run.stderr) }, run.stdout).toEqual({
      code: 1,
      said: [`Error: ${unfinishedCommandLine('init')}`],
    });
    expect(lines(run.stdout).join(' ')).toContain('Which LLM do you want to use?');
    expect(existsSync(join(nodal, 'config.json'))).toBe(false);
  }, 90_000);

  it('`logs <service>` following its file is not unfinished: it keeps following while its watch lives', async () => {
    const { nodal, env } = freshHome();
    const log = join(nodal, 'logs', 'runner.log');
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, 'first line\n');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'logs', 'runner'], {
      cwd: CLI_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (b: Buffer) => (output += b.toString()));
    child.stderr.on('data', (b: Buffer) => (output += b.toString()));
    let exitCode: number | null | undefined;
    const exited = new Promise<void>((resolve) =>
      child.once('exit', (code) => {
        exitCode = code;
        resolve();
      }),
    );
    const until = async (cond: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 60_000;
      while (!cond()) {
        if (exitCode !== undefined)
          throw new Error(`logs ended (${exitCode}) before ${what}:\n${output}`);
        if (Date.now() > deadline) throw new Error(`${what}: not seen within 60 s:\n${output}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    try {
      await until(() => output.includes('Following log'), 'it said it follows');
      // Lines written after: one reaching the output proves the command is
      // alive and doing its work, and nothing was said about an unfinished
      // command. A new line every 200 ms until one is seen, not a single one:
      // `logs` announces its follow BEFORE it takes its position and arms its
      // watch (commands/logs.ts), so a line written in that gap is lost, or
      // waits for the next write. That defect of `logs` is its own fix; this
      // case asserts only what #1281 changes, and does not depend on it.
      let written = 0;
      const write = (): void => appendFileSync(log, `a line written later ${String(++written)}\n`);
      write();
      const writer = setInterval(write, 200);
      try {
        await until(() => /a line written later \d+/.test(output), 'a later line');
      } finally {
        clearInterval(writer);
      }
      expect(exitCode).toBeUndefined();
      expect(output).not.toContain('did not finish');
    } finally {
      // Through the handle we hold.
      child.kill('SIGKILL');
      await exited;
    }
  }, 120_000);
});
