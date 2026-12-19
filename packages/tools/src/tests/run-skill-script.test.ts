import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSkillScriptTool, resolvePythonInterpreter } from '../builtin/run-skill-script.ts';
import type { ToolContext } from '../types.ts';
import { closeJobProcessScope, getSandboxStatus, type RefusedWrite } from '@nodal-agents/sandbox';
import { mustDie, watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SandboxReport } from '../builtin/shell-engine';
import { workspaceDb, type WorkspaceDb } from './workspace-db';

// Une vraie base : la commande relit le réglage du bac à sable de l'espace (#876).
let wdb: WorkspaceDb;
beforeAll(async () => {
  wdb = await workspaceDb();
});

/** Les écritures refusées d'un résultat CONFINÉ ; un résultat non confiné fait échouer. */
function refusedOf(out: { sandbox?: SandboxReport }): readonly RefusedWrite[] {
  if (!out.sandbox?.confined) throw new Error(`not confined: ${JSON.stringify(out.sandbox)}`);
  return out.sandbox.refusedWrites ?? [];
}

// Probed once, through the same engine as the scripts (sandbox included).
const pythonAvailable = (await resolvePythonInterpreter()) !== null;
const sandboxActive = (await getSandboxStatus()).state === 'available';

// Real skill store on disk: <store>/test-skill/{scripts/echo.js, data.txt}.
let storeDir: string;
const SLUG = 'test-skill';

// Unique: under Unix, closing a job's scope kills every process carrying its
// id (#750), and test files run side by side.
const JOB = `run-skill-script-test-${randomUUID()}`;

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    jobId: JOB,
    agentId: 'a',
    entityId: wdb.entityId,
    db: wdb.db,
    jobChatId: null,
    skillStoreDir: storeDir,
    assignedSkillSlugs: [SLUG],
    scriptAuthorizedSkillSlugs: [SLUG],
    ...over,
  };
}

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), 'skillstore-'));
  const skillDir = join(storeDir, SLUG);
  await mkdir(join(skillDir, 'scripts'), { recursive: true });
  // echo.js prints the args it received as JSON — lets us assert REAL execution
  // and that args reach the script verbatim (no shell interpretation).
  await writeFile(
    join(skillDir, 'scripts', 'echo.js'),
    'console.log(JSON.stringify(process.argv.slice(2)));\n',
  );
  await writeFile(join(skillDir, 'data.txt'), 'hello');
  // write-bundle.js pollutes the bundle: writes a file next to the scripts
  // (cwd = the skill folder), like a generation script defaulting to ./outputs.
  await writeFile(
    join(skillDir, 'scripts', 'write-bundle.js'),
    "require('node:fs').mkdirSync('outputs', { recursive: true });\n" +
      "require('node:fs').writeFileSync('outputs/fake.png', 'png');\n",
  );
  // write-shared.js does it right: writes into $NODAL_SHARED_WORKSPACE.
  await writeFile(
    join(skillDir, 'scripts', 'write-shared.js'),
    'const p = process.env.NODAL_SHARED_WORKSPACE;\n' +
      "if (!p) { console.error('no NODAL_SHARED_WORKSPACE'); process.exit(1); }\n" +
      "require('node:fs').writeFileSync(require('node:path').join(p, 'artifact.png'), 'png');\n" +
      'console.log(p);\n',
  );
});

afterAll(async () => {
  await rm(storeDir, { recursive: true, force: true });
});

describe('run_skill_script', () => {
  it('executes a bundled script and returns its real stdout + exit code; args pass verbatim (no shell injection)', async () => {
    const out = await runSkillScriptTool.execute(
      // The third arg contains shell metacharacters — with shell:false they must
      // arrive at the script literally, proving the no-injection guarantee.
      {
        purpose: 'run a bundled script',
        skill: SLUG,
        script: 'scripts/echo.js',
        args: ['--prompt', 'a cat', '; rm -rf /'],
      },
      ctx(),
    );
    expect(out.exitCode).toBe(0);
    expect(out.interpreter).toBe('node');
    expect(out.timedOut).toBe(false);
    expect(JSON.parse(out.stdout.trim())).toEqual(['--prompt', 'a cat', '; rm -rf /']);
  });

  it('refuses execution when the owner has NOT authorized scripts for this agent × skill', async () => {
    await expect(
      runSkillScriptTool.execute(
        { purpose: 'run a bundled script', skill: SLUG, script: 'scripts/echo.js' },
        ctx({ scriptAuthorizedSkillSlugs: [] }),
      ),
    ).rejects.toThrow(/scripts_not_authorized/);
  });

  it('refuses a path that escapes the skill folder (path_escape)', async () => {
    await expect(
      runSkillScriptTool.execute(
        { purpose: 'run a bundled script', skill: SLUG, script: '../../package.json' },
        ctx(),
      ),
    ).rejects.toThrow(/outside the skill folder|escape|resolve/i);
  });

  it('refuses an unsupported script type', async () => {
    await expect(
      runSkillScriptTool.execute(
        { purpose: 'run a bundled script', skill: SLUG, script: 'data.txt' },
        ctx(),
      ),
    ).rejects.toThrow(/unsupported_script_type/);
  });

  // The bundle is the skill's shipped code. Without the OS sandbox a script can
  // still write there, and the tool REPORTS it (bundle_pollution). Under the
  // sandbox (#628) the write is REFUSED: the bundle is not among the folders a
  // script may write to, and the refusal names the path. Which of the two
  // holds depends on this machine — the title says which one ran.
  it.runIf(!sandboxActive)(
    'detects and reports files a script writes into the bundle (bundle_pollution) — sandbox unavailable here',
    async () => {
      const out = await runSkillScriptTool.execute(
        {
          purpose: 'script that pollutes its bundle',
          skill: SLUG,
          script: 'scripts/write-bundle.js',
        },
        ctx(),
      );
      expect(out.exitCode).toBe(0);
      expect(out.bundleWrites).toEqual(['outputs/fake.png']);
      expect(out.warning).toMatch(/bundle_pollution/);
      expect(out.warning).toMatch(/shared workspace/i);
      // Clean up so later tests see a pristine bundle.
      await rm(join(storeDir, SLUG, 'outputs'), { recursive: true, force: true });
    },
  );

  it.runIf(sandboxActive)(
    'refuses a write into the bundle and names the path (sandbox active here)',
    async () => {
      const out = await runSkillScriptTool.execute(
        {
          purpose: 'script that pollutes its bundle',
          skill: SLUG,
          script: 'scripts/write-bundle.js',
        },
        ctx(),
      );
      expect(out.exitCode).not.toBe(0);
      expect(await readdir(join(storeDir, SLUG))).not.toContain('outputs');
      expect(out.bundleWrites).toBeUndefined();
      expect(refusedOf(out).map((r) => r.path)).toContain(join(storeDir, SLUG, 'outputs'));
    },
  );

  it('exposes the shared workspace to the script via NODAL_SHARED_WORKSPACE — writes land there, no warning', async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), 'shared-ws-'));
    try {
      const out = await runSkillScriptTool.execute(
        {
          purpose: 'script writing to the shared workspace',
          skill: SLUG,
          script: 'scripts/write-shared.js',
        },
        ctx({ workspaces: [{ label: 'shared', path: sharedDir }] }),
      );
      expect(out.exitCode).toBe(0);
      // The script SAW the real path and the artifact REALLY landed in shared.
      expect(out.stdout.trim()).toBe(sharedDir);
      expect(await readFile(join(sharedDir, 'artifact.png'), 'utf8')).toBe('png');
      // Nothing new in the bundle → no pollution report.
      expect(out.bundleWrites).toBeUndefined();
      expect(out.warning).toBeUndefined();
      expect(await readdir(join(storeDir, SLUG))).not.toContain('artifact.png');
    } finally {
      await rm(sharedDir, { recursive: true, force: true });
    }
  });

  // Live incident 2026-07-20: on Windows, bare `python` resolved to the
  // Microsoft Store STUB (exit 9009 "Python was not found") and every .py
  // skill script died. The tool now probes py/python/python3 and uses the
  // first that actually answers `--version` — asserted here by REALLY running
  // a Python script end-to-end. Skipped only when the machine has no Python.
  it.skipIf(!pythonAvailable)(
    'runs a real .py script with the probed interpreter (no Store-stub 9009)',
    async () => {
      await writeFile(
        join(storeDir, SLUG, 'scripts', 'hello.py'),
        "import sys\nprint('py-ok', sys.argv[1])\n",
      );
      const out = await runSkillScriptTool.execute(
        {
          purpose: 'run a bundled python script',
          skill: SLUG,
          script: 'scripts/hello.py',
          args: ['42'],
        },
        ctx(),
      );
      expect(out.exitCode).toBe(0);
      expect(out.stdout.trim()).toBe('py-ok 42');
    },
  );

  it('refuses a skill the agent does not hold, even if it was marked authorized', async () => {
    // Authorization passes (slug in scriptAuthorizedSkillSlugs) but the agent
    // does not actually hold the skill → resolveSkillRoot rejects. Defense in depth.
    await expect(
      runSkillScriptTool.execute(
        { purpose: 'run a bundled script', skill: SLUG, script: 'scripts/echo.js' },
        ctx({ assignedSkillSlugs: [] }),
      ),
    ).rejects.toThrow(/not assigned/i);
  });

  // #750 : le Stop du job atteint le script EN COURS (il tournerait jusqu'à son
  // délai), par `ctx.signal` : le processus meurt, son compteur cesse de monter.
  it('Stop during a run_skill_script: the script is killed at once and its marker stops growing @cap:executer-une-commande/moteur', async () => {
    const jobId = `skill-stop-${randomUUID()}`;
    // Dans le workspace du job : le seul endroit où un script confiné écrit.
    const sharedDir = await mkdtemp(join(tmpdir(), 'shared-ws-'));
    const marker = join(sharedDir, 'ticker.count');
    const pidFile = join(sharedDir, 'ticker.pid');
    await writeFile(
      join(storeDir, SLUG, 'scripts', 'ticker.js'),
      "const fs = require('fs'); fs.writeFileSync(process.argv[2], String(process.pid)); let n = 0; setInterval(() => fs.writeFileSync(process.argv[3], String(++n)), 100);\n",
    );
    const stop = new AbortController();
    const started = Date.now();
    let held: ProcessWatch | undefined;
    try {
      const running = runSkillScriptTool.execute(
        {
          purpose: 'a long script',
          skill: SLUG,
          script: 'scripts/ticker.js',
          args: [pidFile, marker],
        },
        ctx({ jobId, signal: stop.signal, workspaces: [{ label: 'shared', path: sharedDir }] }),
      );
      for (let i = 0; i < 200 && !existsSync(marker); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const pid = Number(await readFile(pidFile, 'utf8'));
      // Held while it runs (#1319): its death is read on the process held,
      // never on its number, which another process may carry once it ended.
      held = await watchProcess(pid);
      stop.abort();
      const out = await running;
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(out.exitCode).toBeNull();
      expect(out.stderr).toContain('spawn_error: ABORTED');
      await mustDie(held, 'the skill script', 'the Stop', 5_000);
      const frozen = await readFile(marker, 'utf8');
      await new Promise((r) => setTimeout(r, 400));
      expect(await readFile(marker, 'utf8')).toBe(frozen);
    } finally {
      await closeJobProcessScope(jobId);
      held?.release();
      await rm(sharedDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  }, 60_000);
});
