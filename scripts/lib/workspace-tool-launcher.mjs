// workspace-tool-launcher.mjs — find the workflow steps that start a tool of the
// workspace through `npx` (or `npm exec`).
//
// Why. On 2026-12-17 the `sandbox-windows` job went red with
//
//   Cannot find module 'D:\a\nodal-agents\vitest\vitest.mjs'
//
// before a single test ran. Nothing in the repository had changed: the runner
// had moved from npm 11.20.0 to npm 11.21.3. Measured under Windows, in a
// worktree installed by pnpm, same tree, same command:
//
//   npx npm@11.20.0 exec -- vitest --version   -> vitest/4.1.6
//   npx npm@11.21.3 exec -- vitest --version   -> Cannot find module '...\vitest\vitest.mjs'
//                                                 (the PARENT of the repository)
//
// pnpm writes its Windows launchers (`node_modules/.bin/*.CMD`) with `%~dp0`
// taken as it comes; npm 11.21.3 starts them in a way that makes `%~dp0` the
// working directory instead of the launcher's folder, so every relative path in
// the launcher is wrong. npm's OWN launchers (`:find_dp0`) are not affected, and
// that is why packages fetched from the registry still run.
//
// The tool of the workspace is pnpm's to start: `pnpm exec <tool>` resolves it
// from the workspace and runs it without the npm launcher in between. So a
// workflow never asks npx/`npm exec` for a tool that lives in `node_modules` of
// the repository. What stays allowed: `npx npm@<version>` — that is the npm under
// test (scripts/lib/npm-floor.mjs), fetched from the registry on purpose.
//
// The steps are read AS GitHub reads them: the workflow is parsed as YAML, only
// the `run:` of each step is looked at, and a shell comment is not a command.
// Text inside quotes IS read: `bash -c "npx vitest"`, `sh -c 'npm exec …'` and
// `cmd /c "npx vitest"` start the launcher just as well, and a rule that skipped
// quoted text let them through (review pass 1 of #1240). The consequence is
// accepted: a MESSAGE that merely cites `npx vitest` (an `echo`) is refused too.
// That is a loud refusal naming file, line and step, with the cure in the
// message — reword the text — and no workflow of the repository holds one.
//
// A `run:` composed at run time cannot be checked from the file: it is refused
// and named, never waved through (invariant #4).

import { LineCounter, parseDocument } from 'yaml';

/**
 * `npx` (or `npx.cmd`), `npm exec` / `npm x`, as a word of its own. Read
 * ANYWHERE on the line, quoted or not: `timeout 900 npx vitest`, `time npx …`,
 * `env X=1 npx …`, `xargs npx …`, `bash -c "npx vitest"` all start the launcher,
 * and a rule that only saw the first word of a command let `qa.yml` through
 * (fail-open). Retiring the rules (command position, quote blanking) rather than
 * adding one per shell form is the point: fewer ways to be wrong.
 */
const LAUNCHER = /(?<![\w@/.\-])(?:(npx)(?:\.cmd)?|(npm)\s+(?:exec|x))(?![\w\-])([^;&|)]*)/g;

/**
 * @typedef {{ line: number, step: string, launcher: string, tool: string }} Finding
 */

/** First argument of the launcher that is not a flag: the thing it is asked to run. */
function toolOf(rest) {
  for (const token of rest.trim().split(/\s+/)) {
    if (token === '' || token.startsWith('-')) continue;
    return token.replace(/^["']|["']$/g, '');
  }
  return '';
}

/**
 * Every `npx` / `npm exec` of `text` that asks for something other than `npm@<spec>`.
 * @param {string} text the workflow file
 * @returns {Finding[]}
 */
export function findWorkspaceToolLaunchers(text) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  if (doc.errors.length > 0) {
    throw new Error(`not a valid YAML workflow: ${doc.errors[0].message}`);
  }
  const root = doc.toJS();
  const jobs = root && typeof root === 'object' ? root.jobs : undefined;
  if (!jobs || typeof jobs !== 'object') return [];

  /** @type {Finding[]} */
  const found = [];
  for (const [jobId, job] of Object.entries(jobs)) {
    const steps = job && typeof job === 'object' && Array.isArray(job.steps) ? job.steps : [];
    steps.forEach((step, index) => {
      if (!step || typeof step !== 'object' || !('run' in step)) return;
      const node = doc.getIn(['jobs', jobId, 'steps', index, 'run'], true);
      const start = node && typeof node === 'object' && node.range ? node.range[0] : undefined;
      const line = start === undefined ? 1 : lineCounter.linePos(start).line;
      const label = typeof step.name === 'string' ? step.name : `${jobId}[${index}]`;
      const run = step.run;
      if (typeof run !== 'string') {
        found.push({ line, step: label, launcher: 'run', tool: JSON.stringify(run) });
        return;
      }
      for (const shellLine of run.split('\n')) {
        const command = shellLine.trim();
        if (command === '' || command.startsWith('#')) continue;
        for (const match of command.matchAll(LAUNCHER)) {
          const tool = toolOf(match[3] ?? '');
          if (/^npm@/.test(tool)) continue;
          found.push({ line, step: label, launcher: match[1] ? 'npx' : 'npm exec', tool });
        }
      }
    });
  }
  return found;
}

/** One line a reviewer can act on. */
export function describeLauncher(file, f) {
  const what = f.tool === '' ? '(nothing named)' : f.tool;
  return (
    `${file}:${f.line} step "${f.step}": \`${f.launcher} ${what}\` — use \`pnpm exec ${what}\`; ` +
    'if this is only text (an echo, a message), reword it so it does not spell the launcher'
  );
}
