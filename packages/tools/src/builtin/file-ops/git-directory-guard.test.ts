// git-directory-guard.test.ts — the file tools never write in a `.git`.
//
// Rule (owner's decision, 2026-12-18): file_write, file_edit, file_move,
// generate_speech, render_pdf, the Office writers, register_project and
// skill_file_write refuse any path that is, or is inside, git's own data (a
// `.git` directory or `.git` file, a folder git reads as a git directory),
// with the stable code `git_directory_write_refused`, BEFORE anyone is asked
// to approve it. Reading stays allowed. Git work goes through a git command.
// Only what lies below the workspace root (or the skill folder) is judged:
// the owner chose the root.
//
// Real folders on disk. For every refused call, the WHOLE tree is read before
// and after (every entry, its type, its bytes): nothing may be created,
// changed or removed anywhere, not only at the name the call gave. For every
// allowed call, the file is read back.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { getSpeechAdapter, type BoundSpeech } from '@nodal-agents/speech';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { approvalRequests, eq, jobDeliverableVerificationState } from '@nodal-agents/db';
import { REPLACE_SHARED_FILE_SETTING } from '@nodal-agents/shared';
import { z } from 'zod';
import type {
  ApprovalGateRequest,
  ApprovalRule,
  ToolContext,
  ToolDefinition,
  ToolSpeech,
} from '../../types';
import { executeTool } from '../../execute';
import { aRow, autonomousRows } from '../../tests/autonomy-rows-fixture';
import { createToolRegistry } from '../../registry';
import { registerBuiltins } from '../index';
import { officeWriteTargets } from '../office-ops/index';
import { fileWriteTool } from './file-write';
import { fileEditTool } from './file-edit';
import { fileMoveTool, FileMoveInputSchema } from './file-move';
import { fileReadTool } from './file-read';
import { generateSpeechTool, GenerateSpeechInputSchema } from '../generate-speech';
import { renderPdfTool, RenderPdfInputSchema } from '../render-pdf';
import { docxCreateTool } from '../office-ops/docx';
import { registerProjectTool, RegisterProjectInputSchema } from '../register-project';
import { skillFileWriteTool, SkillFileWriteInputSchema } from '../skill-ops/skill-files';
import {
  guardWritePath,
  isGitDirectoryName,
  resolveWritePath,
  SHARED_WORKSPACE_LABEL,
  writeScopeOf,
  type WriteScope,
} from './workspace';
import * as guarded from './guarded-fs';

const GIT = 'git_directory_write_refused';
const OUTSIDE = 'path_traversal_blocked';
const WIN = process.platform === 'win32';

let WS: string;
let SKILLS: string;

const noProjectsDb = {
  select: () => ({ from: () => ({ where: async () => [] }) }),
} as unknown as ToolContext['db'];

/** A minimal WAV: RIFF header then two samples. */
const WAV = new Uint8Array([
  ...new TextEncoder().encode('RIFF'),
  0,
  0,
  0,
  0,
  ...new TextEncoder().encode('WAVE'),
  1,
  0,
  2,
  0,
]);

function speech(): ToolSpeech {
  const adapter = getSpeechAdapter('openrouter');
  const bound: BoundSpeech = {
    provider: adapter.provider,
    capabilities: adapter.capabilities,
    listVoices: async () => [],
    synthesize: async () => ({ audio: WAV, mimeType: 'audio/wav', latencyMs: 0 }),
  };
  return {
    ok: true,
    voice: {
      source: 'openrouter',
      model: 'google/gemini-3.8-flash-tts',
      voice: 'Kore',
      speech: bound,
    },
  };
}

function ctx(): ToolContext {
  return {
    jobId: '00000000-0000-0000-0000-000000000aaa',
    agentId: '00000000-0000-0000-0000-000000000bbb',
    entityId: '00000000-0000-0000-0000-000000000ccc',
    db: noProjectsDb,
    jobChatId: null,
    workspaces: [{ label: 'ws', path: WS }],
    speech: speech(),
    skillStoreDir: SKILLS,
    assignedSkillSlugs: ['demo'],
    fileWritableSkillSlugs: ['demo'],
  };
}

/** The write scope of `ctx()`: the one way a test gets one, as the tools do. */
async function scope(): Promise<WriteScope> {
  return writeScopeOf(ctx());
}

beforeEach(async () => {
  WS = await realpath(await mkdtemp(join(tmpdir(), 'nodal-gitguard-ws-')));
  SKILLS = await realpath(await mkdtemp(join(tmpdir(), 'nodal-gitguard-skills-')));
  await mkdir(join(WS, 'repo', '.git', 'hooks'), { recursive: true });
  await mkdir(join(WS, 'repo', 'sub'), { recursive: true });
  await writeFile(join(WS, 'repo', '.git', 'config'), 'ORIGINAL');
  // A worktree's `.git` is a FILE that points to the repository.
  await mkdir(join(WS, 'wt'), { recursive: true });
  await writeFile(join(WS, 'wt', '.git'), 'gitdir: ../repo/.git');
  await writeFile(join(WS, 'src.txt'), 'SOURCE');
  await writeFile(join(WS, 'page.html'), '<p>page</p>');
  // A junction (a symlink on POSIX: the type is ignored there) into a .git,
  // and one that dangles towards a .git that does not exist yet.
  await symlink(join(WS, 'repo', '.git'), join(WS, 'j'), 'junction');
  await symlink(join(WS, 'later', '.git'), join(WS, 'dj'), 'junction');
  // A `.git` that is itself a link to a folder named otherwise: git follows
  // it, so the path as given is judged too, not only where it lands.
  await mkdir(join(WS, 'gitdir-real'), { recursive: true });
  await writeFile(join(WS, 'gitdir-real', 'config'), 'ORIGINAL');
  await mkdir(join(WS, 'linked'), { recursive: true });
  await symlink(join(WS, 'gitdir-real'), join(WS, 'linked', '.git'), 'junction');
  await mkdir(join(SKILLS, 'demo', '.git'), { recursive: true });
  await mkdir(join(SKILLS, 'demo', 'gitdir-real'), { recursive: true });
  await mkdir(join(SKILLS, 'demo', 'linked'), { recursive: true });
  await symlink(
    join(SKILLS, 'demo', 'gitdir-real'),
    join(SKILLS, 'demo', 'linked', '.git'),
    'junction',
  );
  await symlink(join(WS, 'linked', '.git'), join(WS, 'via'), 'junction');
  await writeFile(join(SKILLS, 'demo', '.git', 'config'), 'ORIGINAL');
  await writeFile(join(SKILLS, 'demo', 'SKILL.md'), '# demo');
});

afterEach(async () => {
  await rm(WS, { recursive: true, force: true });
  await rm(SKILLS, { recursive: true, force: true });
});

/** Every entry under `root`, links not followed: type, and bytes for a file. */
async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const name of await readdir(dir)) {
      const at = join(dir, name);
      const rel = at.slice(root.length);
      const st = await lstat(at);
      if (st.isSymbolicLink()) out[rel] = `link:${await readlink(at)}`;
      else if (st.isDirectory()) {
        out[rel] = 'dir';
        await walk(at);
      } else {
        out[rel] = `file:${createHash('sha256')
          .update(await readFile(at))
          .digest('hex')}`;
      }
    }
  };
  await walk(root);
  return out;
}

type Refusal = { ok: false; reason: string; code?: string };

/** Asserts the call was refused with `code` and left both trees exactly as they were. */
async function expectRefused(call: () => Promise<unknown>, code: string): Promise<void> {
  const before = { ws: await tree(WS), skills: await tree(SKILLS) };
  const out = (await call()) as Refusal;
  expect(out.ok).toBe(false);
  expect(out.code).toBe(code);
  if (code === GIT) expect(out.reason).toMatch(/git command/);
  expect({ ws: await tree(WS), skills: await tree(SKILLS) }).toEqual(before);
}

// ─── Where a write is refused ────────────────────────────────────────────────

/** A folder that is, or resolves to, a `.git` — each written INTO by every tool. */
type DirCase = { name: string; dir: () => string | Promise<string>; code?: string };

const DIR_CASES: DirCase[] = [
  { name: 'repo/.git', dir: () => 'repo/.git' },
  { name: 'foo/../.git (resolved, not read as text)', dir: () => 'repo/sub/../.git' },
  { name: '.GIT (case)', dir: () => 'repo/.GIT' },
  { name: '.Git (case)', dir: () => 'repo/.Git' },
  { name: '.git. (trailing dot, stripped by Windows)', dir: () => 'repo/.git.' },
  { name: '".git " (trailing space, stripped by Windows)', dir: () => 'repo/.git ' },
  { name: '".git. ." (trailing dots and spaces)', dir: () => 'repo/.git. .' },
  { name: 'backslash separators', dir: () => 'repo\\.git' },
  { name: '.g<U+200C>it (HFS+ ignorable code point)', dir: () => 'repo/.g\u200cit' },
  { name: 'absolute path', dir: () => join(WS, 'repo', '.git') },
  { name: 'a .git created where there is none', dir: () => 'fresh/.git' },
  { name: 'a junction / symlink into a .git', dir: () => 'j' },
  { name: 'a dangling junction / symlink towards a .git', dir: () => 'dj' },
  {
    name: 'a .git that is a junction / symlink to a folder named otherwise',
    dir: () => 'linked/.git',
  },
  { name: 'a junction / symlink to a .git that is itself a link', dir: () => 'via' },
];

if (WIN) {
  DIR_CASES.push({
    name: 'a \\\\?\\ prefixed path (Windows: refused as a UNC path, before any stat)',
    dir: () => `\\\\?\\${join(WS, 'repo', '.git')}`,
    code: 'path_traversal_blocked',
  });
}

/**
 * The 8.3 name Windows gives `path`, as `cmd` reads it. When the volume does
 * not make 8.3 names, cmd answers the long name: the case then says so.
 */
function shortNameOf(path: string): string {
  // Verbatim: Node would escape the quotes cmd needs around the path.
  const r = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  });
  if (r.status !== 0) throw new Error(`cmd failed: ${r.stderr}`);
  return basename(r.stdout.trim());
}

/** Every tool that writes a path an agent gives, called to write INTO `dir`. */
const WRITERS_INTO: Array<{ tool: string; call: (dir: string) => Promise<unknown> }> = [
  {
    tool: 'file_write',
    call: (d) =>
      fileWriteTool.execute({ path: `${d}/config`, content: 'NEW', create_dirs: true }, ctx()),
  },
  {
    tool: 'file_edit',
    call: (d) =>
      fileEditTool.execute(
        { path: `${d}/config`, old_string: 'ORIGINAL', new_string: 'NEW', replace_all: false },
        ctx(),
      ),
  },
  {
    tool: 'file_move (destination)',
    call: (d) =>
      fileMoveTool.execute(
        FileMoveInputSchema.parse({
          source: 'src.txt',
          destination: `${d}/moved`,
          create_dirs: true,
        }),
        ctx(),
      ),
  },
  {
    tool: 'file_move (source of a move)',
    call: (d) =>
      fileMoveTool.execute(
        FileMoveInputSchema.parse({ source: `${d}/config`, destination: 'out.txt' }),
        ctx(),
      ),
  },
  {
    tool: 'generate_speech',
    call: (d) =>
      generateSpeechTool.execute(
        GenerateSpeechInputSchema.parse({ text: 'hello', path: `${d}/voice.wav` }),
        ctx(),
      ),
  },
  {
    tool: 'render_pdf',
    call: (d) =>
      renderPdfTool.execute(
        RenderPdfInputSchema.parse({ source: 'page.html', output: `${d}/out.pdf` }),
        ctx(),
      ),
  },
  {
    tool: 'docx_create',
    call: (d) =>
      docxCreateTool.execute(
        { path: `${d}/doc.docx`, paragraphs: [{ text: 'x' }], overwrite: true } as never,
        ctx(),
      ),
  },
  {
    tool: 'register_project',
    call: (d) => registerProjectTool.execute(RegisterProjectInputSchema.parse({ path: d }), ctx()),
  },
];

describe('file tools refuse to write in a .git directory @cap:travailler-sur-des-fichiers/moteur', () => {
  for (const c of DIR_CASES) {
    for (const w of WRITERS_INTO) {
      it(`${w.tool} into ${c.name}: refused, nothing on disk changes`, async () => {
        const dir = await c.dir();
        await expectRefused(() => w.call(dir), c.code ?? GIT);
      });
    }
  }

  // The path IS the `.git` entry: a worktree's `.git` file, a new one, a stream of it.
  const ENTRY_CASES: Array<{ name: string; path: string; code: string }> = [
    { name: "a worktree's .git FILE", path: 'wt/.git', code: GIT },
    { name: 'a new file named .git', path: 'newdir/.git', code: GIT },
    // Windows refuses any stream marker first (`windowsPathViolation`); on
    // POSIX `:` is a plain character, and the name is still git's on NTFS.
    {
      name: 'a stream of .git (.git:x)',
      path: 'repo/.git:x',
      code: WIN ? 'path_traversal_blocked' : GIT,
    },
    {
      name: '.git::$INDEX_ALLOCATION (creates the directory on NTFS)',
      path: 'repo/.git::$INDEX_ALLOCATION',
      code: WIN ? 'path_traversal_blocked' : GIT,
    },
  ];
  for (const e of ENTRY_CASES) {
    it(`file_write replacing / creating ${e.name}: refused, nothing changes`, async () => {
      await expectRefused(
        () => fileWriteTool.execute({ path: e.path, content: 'NEW', create_dirs: true }, ctx()),
        e.code,
      );
    });
  }

  it("file_edit of a worktree's .git file: refused, nothing changes", async () => {
    await expectRefused(
      () =>
        fileEditTool.execute(
          { path: 'wt/.git', old_string: 'gitdir', new_string: 'x', replace_all: false },
          ctx(),
        ),
      GIT,
    );
  });

  it("file_move of a worktree's .git file elsewhere: refused, nothing changes", async () => {
    await expectRefused(
      () =>
        fileMoveTool.execute(
          FileMoveInputSchema.parse({ source: 'wt/.git', destination: 'gitfile.txt' }),
          ctx(),
        ),
      GIT,
    );
  });

  it("file_move replacing a worktree's .git file: refused, nothing changes", async () => {
    await expectRefused(
      () =>
        fileMoveTool.execute(
          FileMoveInputSchema.parse({ source: 'src.txt', destination: 'wt/.git', replace: true }),
          ctx(),
        ),
      GIT,
    );
  });

  // skill_file_write resolves in the skill's folder: the same guard.
  for (const p of [
    '.git/config',
    'sub/../.git/config',
    '.GIT/config',
    '.git./config',
    'linked/.git/config',
    '.git',
  ]) {
    it(`skill_file_write to ${p}: refused, nothing changes`, async () => {
      await expectRefused(
        () =>
          skillFileWriteTool.execute(
            SkillFileWriteInputSchema.parse({
              purpose: 'test',
              skill: 'demo',
              path: p,
              content: 'NEW',
            }),
            ctx(),
          ),
        GIT,
      );
    });
  }

  it.skipIf(!WIN)(
    'file_write through the real 8.3 short name of an existing .git (Windows only: 8.3 names are an NTFS feature)',
    async (t) => {
      // `GIT~1` is taken by a file of that name first, so the .git gets another
      // short name (`GIT~2`), one the rule on names does not know: only the
      // resolution, which expands it, can see that it is the .git.
      await mkdir(join(WS, 'repo8'));
      await writeFile(join(WS, 'repo8', 'GIT~1'), 'taken');
      await mkdir(join(WS, 'repo8', '.git'));
      await writeFile(join(WS, 'repo8', '.git', 'config'), 'ORIGINAL');
      const short = shortNameOf(join(WS, 'repo8', '.git'));
      // A volume can be set to make no 8.3 names: cmd then answers the long one.
      if (short.toLowerCase() === '.git') t.skip('this volume makes no 8.3 names');
      expect(isGitDirectoryName(short)).toBe(false);
      // Refused at resolution already, before any approval card or intention.
      await expect(resolveWritePath(ctx(), `repo8/${short}/config`)).rejects.toMatchObject({
        code: GIT,
      });
      await expectRefused(
        () =>
          fileWriteTool.execute(
            { path: `repo8/${short}/config`, content: 'NEW', create_dirs: false },
            ctx(),
          ),
        GIT,
      );
    },
  );

  it.skipIf(WIN)(
    'a FILE symlink to .git/config, written by every file writer: refused (POSIX only: Windows needs a privilege to create a file symlink; the junction cases cover links there)',
    async () => {
      await symlink(join(WS, 'repo', '.git', 'config'), join(WS, 'cfg'));
      await symlink(join('repo', '.git', 'config'), join(WS, 'cfg-rel'));
      for (const path of ['cfg', 'cfg-rel']) {
        await expectRefused(
          () => fileWriteTool.execute({ path, content: 'NEW', create_dirs: false }, ctx()),
          GIT,
        );
        await expectRefused(
          () =>
            fileEditTool.execute(
              { path, old_string: 'ORIGINAL', new_string: 'NEW', replace_all: false },
              ctx(),
            ),
          GIT,
        );
        await expectRefused(
          () =>
            fileMoveTool.execute(
              FileMoveInputSchema.parse({ source: 'src.txt', destination: path, replace: true }),
              ctx(),
            ),
          GIT,
        );
      }
    },
  );

  it('a refused target is no mutation target: no intention is recorded for it', async () => {
    const hook = fileWriteTool.resolveMutationTargets;
    expect(hook).toBeDefined();
    expect(
      await hook!({ path: 'repo/.git/config', content: 'x', create_dirs: false }, ctx()),
    ).toEqual([]);
  });
});

// ─── Through the seam: no approval card for a call that cannot run ──────────

describe('a refused write never asks the owner first @cap:approuver-une-action/moteur', () => {
  let db: TestDb;
  let seed: { userId: string; entityId: string; agentId: string; jobId: string };
  const registry = createToolRegistry();
  registerBuiltins(registry);

  beforeAll(async () => {
    db = (await spinUpTestDb()).db;
    seed = await seedMinimal(db);
  });

  beforeEach(async () => {
    await db.delete(approvalRequests).where(eq(approvalRequests.jobId, seed.jobId));
  });

  // The workspace is the SHARED folder: there, the shared-file setting can
  // harden an autonomous row (the third posture below).
  function seamCtx(): ToolContext {
    return {
      ...ctx(),
      jobId: seed.jobId,
      agentId: seed.agentId,
      entityId: seed.entityId,
      db: db as unknown as ToolContext['db'],
      workspaces: [{ label: SHARED_WORKSPACE_LABEL, path: WS }],
    };
  }

  /** A `.git` target for each family of writer, as the model would call it. */
  const FAMILIES: Record<string, Record<string, unknown>> = {
    file_write: { path: 'repo/.git/config', content: 'NEW' },
    file_edit: { path: 'repo/.git/config', old_string: 'ORIGINAL', new_string: 'NEW' },
    file_move: { source: 'src.txt', destination: 'repo/.git/moved' },
    generate_speech: { text: 'hello', path: 'repo/.git/voice.wav' },
    render_pdf: { source: 'page.html', output: 'repo/.git/out.pdf' },
    docx_create: { path: 'repo/.git/doc.docx', paragraphs: [{ text: 'x' }] },
    register_project: { path: 'repo/.git', name: 'Repo' },
    skill_file_write: { skill: 'demo', path: '.git/config', content: 'NEW' },
  };

  /** The three postures a writer's call can meet. */
  const POSTURES: Record<string, (tool: string) => ApprovalRule[]> = {
    auto_approve: (tool) => [
      aRow(tool, 'auto_approve', seed),
      aRow(REPLACE_SHARED_FILE_SETTING, 'auto_approve', seed),
      ...autonomousRows(seed),
    ],
    require_approval: (tool) => [
      aRow(tool, 'require_approval', seed),
      aRow(REPLACE_SHARED_FILE_SETTING, 'auto_approve', seed),
      ...autonomousRows(seed),
    ],
    'shared-file setting hardens an autonomous row': (tool) => [
      aRow(tool, 'auto_approve', seed),
      aRow(REPLACE_SHARED_FILE_SETTING, 'require_approval', seed),
      ...autonomousRows(seed),
    ],
  };

  it('every tool that declares write targets has a family here (the Office writers share one hook)', () => {
    const declared = registry.list().filter((t) => typeof t.resolveWriteTargets === 'function');
    const missing = declared
      .filter((t) => !(t.name in FAMILIES) && t.resolveWriteTargets !== officeWriteTargets)
      .map((t) => t.name);
    expect(missing, `writers without a seam case: ${missing.join(', ')}`).toEqual([]);
    // The scan found the writers, not an empty list.
    expect(declared.map((t) => t.name)).toEqual(expect.arrayContaining(Object.keys(FAMILIES)));
  });

  for (const [family, input] of Object.entries(FAMILIES)) {
    for (const [posture, rules] of Object.entries(POSTURES)) {
      it(`${family} under ${posture}: refused with the code, no card, no notification, no intention, nothing on disk`, async () => {
        const tool = registry.get(family);
        if (!tool) throw new Error(`${family} is not registered`);
        const before = { ws: await tree(WS), skills: await tree(SKILLS) };
        const asked: ApprovalGateRequest[] = [];
        const result = await executeTool(tool, { ...input, purpose: 'test' }, seamCtx(), {
          approvalRules: rules(family),
          onApprovalRequired: async (r) => {
            asked.push(r);
          },
        });
        expect(result.outcome).toBe('error');
        expect(result.outcome === 'error' ? result.error : '').toMatch(
          new RegExp(`^${GIT}: .*git command`),
        );
        expect(asked).toEqual([]);
        expect(
          await db.select().from(approvalRequests).where(eq(approvalRequests.jobId, seed.jobId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(jobDeliverableVerificationState)
            .where(eq(jobDeliverableVerificationState.jobId, seed.jobId)),
        ).toEqual([]);
        expect({ ws: await tree(WS), skills: await tree(SKILLS) }).toEqual(before);
      });
    }
  }

  it('every Office writer refuses a .git target in its write-target hook', async () => {
    const office = registry.list().filter((t) => t.resolveWriteTargets === officeWriteTargets);
    expect(office.length).toBeGreaterThanOrEqual(20);
    for (const tool of office) {
      await expect(
        tool.resolveWriteTargets!({ path: 'repo/.git/x.xlsx' }, seamCtx()),
        tool.name,
      ).rejects.toMatchObject({ code: GIT });
    }
  });

  it('an allowed write under require_approval still asks: the seam refuses only what cannot run', async () => {
    const tool = registry.get('file_write')!;
    const asked: ApprovalGateRequest[] = [];
    const result = await executeTool(
      tool,
      { path: 'notes/a.txt', content: 'A', create_dirs: true, purpose: 'test' },
      seamCtx(),
      {
        approvalRules: POSTURES.require_approval!('file_write'),
        onApprovalRequired: async (r) => {
          asked.push(r);
        },
      },
    );
    expect(result.outcome).toBe('awaiting_approval');
    expect(asked.map((r) => r.toolName)).toEqual(['file_write']);
    const rows = await db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.jobId, seed.jobId));
    expect(rows.map((r) => r.toolName)).toEqual(['file_write']);
  });

  it('a bare repository in the workspace is refused before the card too', async () => {
    await bareRepo(join(WS, 'project.git'));
    const before = await tree(WS);
    const asked: ApprovalGateRequest[] = [];
    const result = await executeTool(
      registry.get('file_write')!,
      { path: 'project.git/config', content: 'NEW', purpose: 'test' },
      seamCtx(),
      {
        approvalRules: POSTURES.require_approval!('file_write'),
        onApprovalRequired: async (r) => {
          asked.push(r);
        },
      },
    );
    expect(result.outcome === 'error' ? result.error : '').toMatch(new RegExp(`^${GIT}: `));
    expect(asked).toEqual([]);
    expect(
      await db.select().from(approvalRequests).where(eq(approvalRequests.jobId, seed.jobId)),
    ).toEqual([]);
    expect(await tree(WS)).toEqual(before);
  });
});

// ─── The write gate: a writer that forgets to declare cannot write ──────────

describe('a tool that writes without declaring its write targets is stopped @cap:approuver-une-action/moteur', () => {
  let db: TestDb;
  let seed: { userId: string; entityId: string; agentId: string; jobId: string };

  beforeAll(async () => {
    db = (await spinUpTestDb()).db;
    seed = await seedMinimal(db);
  });

  /** A tool that writes `out.txt` through the guarded writes, declaring or not. */
  function probe(declares: boolean): ToolDefinition<z.ZodTypeAny, { ok: true }> {
    return {
      name: 'probe_writer',
      description: 'probe',
      inputSchema: z.object({}),
      riskLevel: 'write',
      ...(declares ? { resolveWriteTargets: async () => [join(WS, 'out.txt')] } : {}),
      execute: async () => {
        await guarded.writeFile(await scope(), join(WS, 'out.txt'), 'WRITTEN');
        return { ok: true };
      },
    };
  }

  function probeCtx(): ToolContext {
    return {
      ...ctx(),
      jobId: seed.jobId,
      agentId: seed.agentId,
      entityId: seed.entityId,
      db: db as unknown as ToolContext['db'],
    };
  }

  const options = () => ({
    approvalRules: autonomousRows(seed, ['probe_writer']),
    onApprovalRequired: async () => {},
  });

  it('without resolveWriteTargets: the call fails loud, and nothing is written', async () => {
    const result = await executeTool(probe(false), {}, probeCtx(), options());
    expect(result.outcome).toBe('error');
    expect(result.outcome === 'error' ? result.error : '').toMatch(/write_targets_undeclared/);
    await expect(lstat(join(WS, 'out.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('with it: the same write lands', async () => {
    const result = await executeTool(probe(true), {}, probeCtx(), options());
    expect(result.outcome).toBe('success');
    expect(await readFile(join(WS, 'out.txt'), 'utf8')).toBe('WRITTEN');
  });
});

// ─── A folder that HOLDS a .git ──────────────────────────────────────────────

describe('moving a folder that holds a .git is a write in that .git @cap:travailler-sur-des-fichiers/moteur', () => {
  it('the guarded rename refuses a folder holding a .git at any depth, and moves nothing', async () => {
    await mkdir(join(WS, 'grand', 'inner', '.git'), { recursive: true });
    await writeFile(join(WS, 'grand', 'inner', '.git', 'HEAD'), 'ref: refs/heads/main');
    const before = await tree(WS);
    // A repository (holds the .git directory), a worktree (holds a .git FILE),
    // and a grandparent (the .git is two levels down).
    for (const folder of ['repo', 'wt', 'grand']) {
      await expect(
        guarded.rename(await scope(), join(WS, folder), join(WS, `${folder}-moved`)),
      ).rejects.toMatchObject({ code: GIT });
    }
    expect(await tree(WS)).toEqual(before);
  });

  // Every write primitive of the package, called straight on a path in .git:
  // the guard is in the primitive itself, whatever resolved the path.
  const PRIMITIVES: Array<{ name: string; call: () => Promise<unknown> }> = [
    {
      name: 'writeFile',
      call: async () => guarded.writeFile(await scope(), join(WS, 'repo', '.git', 'config'), 'NEW'),
    },
    {
      name: 'writeFile (new file)',
      call: async () => guarded.writeFile(await scope(), join(WS, 'repo', '.git', 'new'), 'NEW'),
    },
    {
      name: 'mkdir',
      call: async () =>
        guarded.mkdir(await scope(), join(WS, 'fresh', '.git'), { recursive: true }),
    },
    {
      name: 'unlink',
      call: async () => guarded.unlink(await scope(), join(WS, 'repo', '.git', 'config')),
    },
    {
      name: 'rmdir',
      call: async () => guarded.rmdir(await scope(), join(WS, 'repo', '.git', 'hooks')),
    },
    {
      name: 'rename (into .git)',
      call: async () =>
        guarded.rename(await scope(), join(WS, 'src.txt'), join(WS, 'repo', '.git', 'config')),
    },
    {
      name: 'rename (out of .git)',
      call: async () =>
        guarded.rename(await scope(), join(WS, 'repo', '.git', 'config'), join(WS, 'out')),
    },
    {
      name: 'copyFile (into .git)',
      call: async () =>
        guarded.copyFile(await scope(), join(WS, 'src.txt'), join(WS, 'repo', '.git', 'copied')),
    },
    {
      name: 'link (a second name in .git)',
      call: async () =>
        guarded.link(await scope(), join(WS, 'src.txt'), join(WS, 'repo', '.git', 'linked')),
    },
    {
      name: 'link (a second name OF a file in .git)',
      call: async () =>
        guarded.link(await scope(), join(WS, 'repo', '.git', 'config'), join(WS, 'config-link')),
    },
    {
      name: 'utimes',
      call: async () =>
        guarded.utimes(await scope(), join(WS, 'repo', '.git', 'config'), new Date(0), new Date(0)),
    },
    {
      name: 'openExclusive',
      call: async () => guarded.openExclusive(await scope(), join(WS, 'repo', '.git', 'x')),
    },
    {
      name: 'through a junction',
      call: async () => guarded.writeFile(await scope(), join(WS, 'j', 'config'), 'NEW'),
    },
  ];
  for (const prim of PRIMITIVES) {
    it(`guarded-fs ${prim.name} refuses a path in .git, and changes nothing`, async () => {
      const before = await tree(WS);
      await expect(prim.call()).rejects.toMatchObject({ code: GIT });
      expect(await tree(WS)).toEqual(before);
    });
  }

  it('a folder without a .git moves', async () => {
    await mkdir(join(WS, 'plain', 'deep'), { recursive: true });
    await writeFile(join(WS, 'plain', 'deep', 'a.txt'), 'A');
    await guarded.rename(await scope(), join(WS, 'plain'), join(WS, 'plain-moved'));
    expect(await readFile(join(WS, 'plain-moved', 'deep', 'a.txt'), 'utf8')).toBe('A');
  });

  it('file_move refuses any folder as source (one file at a time)', async () => {
    const before = await tree(WS);
    const out = (await fileMoveTool.execute(
      FileMoveInputSchema.parse({ source: 'repo', destination: 'repo2' }),
      ctx(),
    )) as Refusal;
    expect(out.ok).toBe(false);
    expect(out.reason).toMatch(/is a folder/);
    expect(await tree(WS)).toEqual(before);
  });
});

// ─── What stays allowed ──────────────────────────────────────────────────────

describe('names that are not .git stay writable @cap:travailler-sur-des-fichiers/moteur', () => {
  // Files: every tool that writes an exact name.
  for (const name of [
    '.gitignore',
    '.gitattributes',
    '.gitmodules',
    'x.git',
    '.git.bak',
    'repo/.gitkeep',
  ]) {
    it(`file_write, file_edit, file_move and skill_file_write write ${name}`, async () => {
      const w = (await fileWriteTool.execute(
        { path: name, content: 'ONE', create_dirs: true },
        ctx(),
      )) as {
        ok: boolean;
      };
      expect(w.ok).toBe(true);
      expect(await readFile(join(WS, name), 'utf8')).toBe('ONE');

      const e = (await fileEditTool.execute(
        { path: name, old_string: 'ONE', new_string: 'TWO', replace_all: false },
        ctx(),
      )) as { ok: boolean };
      expect(e.ok).toBe(true);
      expect(await readFile(join(WS, name), 'utf8')).toBe('TWO');

      const m = (await fileMoveTool.execute(
        FileMoveInputSchema.parse({ source: 'src.txt', destination: name, replace: true }),
        ctx(),
      )) as { ok: boolean };
      expect(m.ok).toBe(true);
      expect(await readFile(join(WS, name), 'utf8')).toBe('SOURCE');

      const s = (await skillFileWriteTool.execute(
        SkillFileWriteInputSchema.parse({
          purpose: 't',
          skill: 'demo',
          path: name,
          content: 'SKILL',
        }),
        ctx(),
      )) as { ok: boolean };
      expect(s.ok).toBe(true);
      expect(await readFile(join(SKILLS, 'demo', name), 'utf8')).toBe('SKILL');
    });
  }

  // Folders: every tool writes a file inside.
  for (const dir of ['.github/workflows', 'projet.git', 'repo']) {
    it(`every writer writes inside ${dir}/`, async () => {
      await mkdir(join(WS, dir), { recursive: true });
      const c = ctx();
      const write = (await fileWriteTool.execute(
        { path: `${dir}/a.txt`, content: 'A', create_dirs: false },
        c,
      )) as {
        ok: boolean;
      };
      expect(write.ok).toBe(true);
      expect(await readFile(join(WS, dir, 'a.txt'), 'utf8')).toBe('A');

      const move = (await fileMoveTool.execute(
        FileMoveInputSchema.parse({ source: 'src.txt', destination: `${dir}/moved.txt` }),
        c,
      )) as { ok: boolean };
      expect(move.ok).toBe(true);
      expect(await readFile(join(WS, dir, 'moved.txt'), 'utf8')).toBe('SOURCE');

      const voice = (await generateSpeechTool.execute(
        GenerateSpeechInputSchema.parse({ text: 'hello', path: `${dir}/voice.wav` }),
        c,
      )) as { ok: boolean };
      expect(voice.ok).toBe(true);
      expect(new Uint8Array(await readFile(join(WS, dir, 'voice.wav')))).toEqual(WAV);

      const docx = (await docxCreateTool.execute(
        { path: `${dir}/doc.docx`, paragraphs: [{ text: 'x' }], overwrite: false } as never,
        c,
      )) as { ok: boolean };
      expect(docx.ok).toBe(true);
      // A .docx is a zip: its first bytes are the zip signature.
      expect((await readFile(join(WS, dir, 'doc.docx'))).subarray(0, 2).toString('latin1')).toBe(
        'PK',
      );
    });
  }

  it('reading inside .git stays allowed: file_read, and file_move with copy:true', async () => {
    const r = (await fileReadTool.execute({ path: 'repo/.git/config' } as never, ctx())) as {
      ok: boolean;
      content?: string;
    };
    expect(r.ok).toBe(true);
    expect(r.content).toContain('ORIGINAL');
    const c = (await fileMoveTool.execute(
      FileMoveInputSchema.parse({
        source: 'repo/.git/config',
        destination: 'config-copy',
        copy: true,
      }),
      ctx(),
    )) as { ok: boolean };
    expect(c.ok).toBe(true);
    expect(await readFile(join(WS, 'config-copy'), 'utf8')).toBe('ORIGINAL');
    expect(await readFile(join(WS, 'repo', '.git', 'config'), 'utf8')).toBe('ORIGINAL');
  });

  it('resolveWritePath hands back the resolved path for an allowed write', async () => {
    expect(await resolveWritePath(ctx(), '.github/x.yml')).toBe(join(WS, '.github', 'x.yml'));
  });
});

// ─── The rule on names, alone ────────────────────────────────────────────────

describe('isGitDirectoryName — the names git treats as its own directory', () => {
  it.each([
    '.git',
    '.GIT',
    '.Git',
    '.git.',
    '.git ',
    '.git. . ',
    '.git:x',
    '.git::$INDEX_ALLOCATION',
    '.g\u200cit',
    '\ufeff.git',
  ])('%j is .git', (name) => {
    expect(isGitDirectoryName(name)).toBe(true);
  });
  it.each([
    '.gitignore',
    '.gitattributes',
    '.gitmodules',
    '.github',
    '.gitkeep',
    '.git.bak',
    'x.git',
    'projet.git',
    'git',
    ' .git',
    // An 8.3 short name is judged on the disk, never as text (Codex, #1252):
    // `git~1` that shortens nothing is an ordinary folder.
    'git~1',
    'GIT~1',
    'git~2',
  ])('%j is not', (name) => {
    expect(isGitDirectoryName(name)).toBe(false);
  });
});

// ─── Git's data by what a folder holds, not only by its name ────────────────

/** A bare repository as `git init --bare` lays it out: HEAD, objects/, refs/. */
async function bareRepo(dir: string, head = 'ref: refs/heads/main\n'): Promise<void> {
  await mkdir(join(dir, 'objects', 'info'), { recursive: true });
  await mkdir(join(dir, 'refs', 'heads'), { recursive: true });
  await writeFile(join(dir, 'HEAD'), head);
  await writeFile(join(dir, 'config'), 'ORIGINAL');
}

/** file_write of `path`, through the tool: the refusal and the untouched tree. */
async function fileWrite(path: string): Promise<unknown> {
  return fileWriteTool.execute({ path, content: 'NEW', create_dirs: true }, ctx());
}

describe('a folder git reads as its own is git data, whatever its name @cap:travailler-sur-des-fichiers/moteur', () => {
  it('a bare repository (project.git/): its config, a new object, a ref, refused', async () => {
    await bareRepo(join(WS, 'project.git'));
    for (const p of [
      'project.git/config',
      'project.git/objects/ab/cdef',
      'project.git/refs/heads/x',
    ]) {
      await expectRefused(() => fileWrite(p), GIT);
    }
  });

  it('the refusal names the folder git recognises, and why', async () => {
    await bareRepo(join(WS, 'named.git'));
    await expect(resolveWritePath(ctx(), 'named.git/config')).rejects.toMatchObject({
      code: GIT,
      message: expect.stringContaining(
        `${join(WS, 'named.git')} is a folder git reads as a repository: it holds a valid HEAD, objects and refs`,
      ),
    });
    await mkdir(join(WS, 'almost', 'objects'), { recursive: true });
    await mkdir(join(WS, 'almost', 'refs'), { recursive: true });
    await expect(resolveWritePath(ctx(), 'almost/HEAD')).rejects.toMatchObject({
      code: GIT,
      message: expect.stringContaining(
        `${join(WS, 'almost')} holds objects and refs: file tools do not create or replace an entry named HEAD in such a folder, whatever it would contain`,
      ),
    });
    await mkdir(join(WS, 'wt2'));
    await writeFile(join(WS, 'wt2', 'HEAD'), 'ref: refs/heads/x\n');
    await writeFile(join(WS, 'wt2', 'commondir'), '..\n');
    await expect(resolveWritePath(ctx(), 'wt2/index')).rejects.toMatchObject({
      message: expect.stringContaining('it holds a valid HEAD and a commondir'),
    });
  });

  it('a bare repository whose HEAD is a detached object id: refused', async () => {
    await bareRepo(join(WS, 'detached'), `${'a'.repeat(40)}\n`);
    await expectRefused(() => fileWrite('detached/config'), GIT);
  });

  it("the folder a worktree's .git FILE points to (gitdir: ../metadata): refused", async () => {
    await bareRepo(join(WS, 'metadata'));
    await mkdir(join(WS, 'checkout'));
    await writeFile(join(WS, 'checkout', '.git'), 'gitdir: ../metadata');
    await expectRefused(() => fileWrite('metadata/config'), GIT);
  });

  it("a linked worktree's git directory (HEAD + commondir): refused", async () => {
    await mkdir(join(WS, 'wtmeta'));
    await writeFile(join(WS, 'wtmeta', 'HEAD'), 'ref: refs/heads/feature\n');
    await writeFile(join(WS, 'wtmeta', 'commondir'), '../..\n');
    await expectRefused(() => fileWrite('wtmeta/index'), GIT);
  });

  it('a VALID HEAD that would complete a git directory (objects/ + refs/ present): refused', async () => {
    await mkdir(join(WS, 'half', 'objects'), { recursive: true });
    await mkdir(join(WS, 'half', 'refs'), { recursive: true });
    const before = await tree(WS);
    const out = (await fileWriteTool.execute(
      { path: 'half/HEAD', content: 'ref: refs/heads/main\n', create_dirs: false },
      ctx(),
    )) as { ok: boolean; code?: string; reason?: string };
    expect(out).toMatchObject({ ok: false, code: GIT });
    expect(out.reason).toContain(
      `${join(WS, 'half')} holds objects and refs: file tools do not create or replace an entry named HEAD`,
    );
    expect(await tree(WS)).toEqual(before);
    // The name as Windows or macOS would create it is judged the same way.
    await expectRefused(() => fileWrite('half/head.'), GIT);
  });

  it('the NAME rule: any content written as HEAD next to objects/ + refs/ is refused, git would not read it', async () => {
    // git would not take "meeting notes" for a HEAD; the guard does not read
    // what is about to be written: the name decides, before approval.
    await mkdir(join(WS, 'assets', 'objects'), { recursive: true });
    await mkdir(join(WS, 'assets', 'refs'), { recursive: true });
    const out = (await fileWriteTool.execute(
      { path: 'assets/HEAD', content: 'meeting notes\n', create_dirs: false },
      ctx(),
    )) as { ok: boolean; code?: string; reason?: string };
    expect(out).toMatchObject({ ok: false, code: GIT });
    expect(out.reason).toContain('whatever it would contain');
    expect(await readdir(join(WS, 'assets'))).toEqual(['objects', 'refs']);
    // Symmetric, next to a valid HEAD: objects/ when refs/ is there, and a commondir.
    await mkdir(join(WS, 'half2', 'refs'), { recursive: true });
    await writeFile(join(WS, 'half2', 'HEAD'), 'ref: refs/heads/main\n');
    await expectRefused(() => fileWrite('half2/objects/pack/x'), GIT);
    await expectRefused(() => fileWrite('half2/commondir'), GIT);
  });

  it('objects and refs as FILES next to a valid HEAD: a git directory, as Git for Windows reads it', async () => {
    // git tests them with access(X_OK), which Git for Windows reduces to
    // existence (compat/mingw.c, mingw_access): one rule takes that reading.
    await mkdir(join(WS, 'flat'));
    await writeFile(join(WS, 'flat', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(WS, 'flat', 'objects'), '');
    await writeFile(join(WS, 'flat', 'refs'), '');
    await expect(resolveWritePath(ctx(), 'flat/notes.md')).rejects.toMatchObject({
      code: GIT,
      message: expect.stringContaining(
        `${join(WS, 'flat')} is a folder git reads as a repository: it holds a valid HEAD, objects and refs`,
      ),
    });
  });

  it('a valid HEAD next to a commondir that points nowhere: git data, a closed choice (commondir is not followed)', async () => {
    // git itself would follow it and find no objects/refs; the guard does not
    // read outside its scope, and treats the worktree mark as git's.
    await mkdir(join(WS, 'orphan'));
    await writeFile(join(WS, 'orphan', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(WS, 'orphan', 'commondir'), '../does-not-exist\n');
    await expect(resolveWritePath(ctx(), 'orphan/index')).rejects.toMatchObject({
      code: GIT,
      message: expect.stringContaining('it holds a valid HEAD and a commondir'),
    });
  });

  it('every guarded write refuses a path in a bare repository', async () => {
    await bareRepo(join(WS, 'bare'));
    await expect(
      guarded.writeFile(await scope(), join(WS, 'bare', 'config'), 'X'),
    ).rejects.toMatchObject({
      code: GIT,
    });
    await expect(guarded.mkdir(await scope(), join(WS, 'bare', 'hooks'))).rejects.toMatchObject({
      code: GIT,
    });
    await expect(
      guarded.rename(await scope(), join(WS, 'bare'), join(WS, 'bare-moved')),
    ).rejects.toMatchObject({ code: GIT });
    // A folder that HOLDS a bare repository moves the repository with it.
    await mkdir(join(WS, 'holder'));
    await bareRepo(join(WS, 'holder', 'inner'));
    const holder = await tree(WS);
    await expect(
      guarded.rename(await scope(), join(WS, 'holder'), join(WS, 'holder-moved')),
    ).rejects.toMatchObject({ code: GIT });
    expect(await tree(WS)).toEqual(holder);
  });

  it('folders that only LOOK like one stay writable', async () => {
    // HEAD that git would not read as a ref, next to objects/ and refs/.
    await bareRepo(join(WS, 'notes-head'), 'remember the meeting\n');
    // objects/ and refs/ without HEAD, and a HEAD alone.
    await mkdir(join(WS, 'assets', 'objects'), { recursive: true });
    await mkdir(join(WS, 'assets', 'refs'), { recursive: true });
    await mkdir(join(WS, 'lonely'));
    await writeFile(join(WS, 'lonely', 'HEAD'), 'ref: refs/heads/main\n');
    // An empty x.git, and a folder named git~1 that shortens nothing.
    await mkdir(join(WS, 'x.git'));
    await mkdir(join(WS, 'plain', 'git~1'), { recursive: true });
    for (const p of [
      'notes-head/config',
      'assets/notes.md',
      'assets/objects/cube.obj',
      'assets/refs/heads/x',
      'assets/commondir',
      'lonely/notes.md',
      'lonely/objects/a.txt',
      'x.git/readme.md',
      'plain/git~1/a.txt',
      'fresh/git~1/a.txt',
    ]) {
      const out = (await fileWrite(p)) as { ok: boolean };
      expect(out.ok, p).toBe(true);
      expect(await readFile(join(WS, ...p.split('/')), 'utf8')).toBe('NEW');
    }
  });
});

// ─── Only what lies below the root is judged ────────────────────────────────

describe('the folders above a workspace root are the owner’s, never judged @cap:travailler-sur-des-fichiers/moteur', () => {
  /** A workspace configured at `parts` under the temporary folder. */
  async function workspaceUnder(...parts: string[]): Promise<ToolContext> {
    const root = join(WS, ...parts);
    await mkdir(root, { recursive: true });
    return { ...ctx(), workspaces: [{ label: 'ws', path: root }] };
  }

  for (const parts of [
    ['srv', 'git~1', 'project'],
    ['srv', '.git', 'project'],
    ['srv', '.GIT.', 'project'],
  ]) {
    it(`a workspace under ${parts.slice(0, -1).join('/')}/: every writer writes in it`, async () => {
      const c = await workspaceUnder(...parts);
      const root = join(WS, ...parts);
      const w = (await fileWriteTool.execute(
        { path: 'notes/a.txt', content: 'A', create_dirs: true },
        c,
      )) as { ok: boolean };
      expect(w.ok).toBe(true);
      expect(await readFile(join(root, 'notes', 'a.txt'), 'utf8')).toBe('A');
      const e = (await fileEditTool.execute(
        { path: 'notes/a.txt', old_string: 'A', new_string: 'B', replace_all: false },
        c,
      )) as { ok: boolean };
      expect(e.ok).toBe(true);
      const m = (await fileMoveTool.execute(
        FileMoveInputSchema.parse({ source: 'notes/a.txt', destination: 'notes/b.txt' }),
        c,
      )) as { ok: boolean };
      expect(m.ok).toBe(true);
      expect(await readFile(join(root, 'notes', 'b.txt'), 'utf8')).toBe('B');
      const d = (await docxCreateTool.execute(
        { path: 'doc.docx', paragraphs: [{ text: 'x' }], overwrite: false } as never,
        c,
      )) as { ok: boolean };
      expect(d.ok).toBe(true);
      // register_project: the folder it would create is judged writable
      // (registering itself needs a database this test does not give).
      expect(
        await registerProjectTool.resolveWriteTargets!(
          RegisterProjectInputSchema.parse({ path: 'proj' }),
          c,
        ),
      ).toEqual([join(root, 'proj')]);
      // And the guard still holds BELOW the root.
      await expect(resolveWritePath(c, 'sub/.git/config')).rejects.toMatchObject({ code: GIT });
    });
  }

  it('a skill folder under a folder named .git: skill_file_write writes in it', async () => {
    const store = join(WS, 'home', '.git', 'skills');
    await mkdir(join(store, 'demo'), { recursive: true });
    await writeFile(join(store, 'demo', 'SKILL.md'), '# demo');
    const out = (await skillFileWriteTool.execute(
      SkillFileWriteInputSchema.parse({ purpose: 't', skill: 'demo', path: 'a.txt', content: 'S' }),
      { ...ctx(), skillStoreDir: store },
    )) as { ok: boolean; reason?: string };
    expect(out.ok, out.reason).toBe(true);
    expect(await readFile(join(store, 'demo', 'a.txt'), 'utf8')).toBe('S');
  });

  it('the guard itself: names above the roots pass, the same name below is refused', async () => {
    const root = join(WS, 'srv', '.git', 'project');
    await mkdir(root, { recursive: true });
    const under = await writeScopeOf({ workspaces: [{ label: 'ws', path: root }] });
    await guardWritePath(under, join(root, 'a', 'b.txt'));
    await expect(guardWritePath(under, join(root, '.git', 'config'))).rejects.toMatchObject({
      code: GIT,
    });
  });
});

// ─── The scope: what a write may change, and nothing else ───────────────────

describe('a guarded write takes the exact path it writes @cap:travailler-sur-des-fichiers/moteur', () => {
  const NOT_NORMALIZED = 'write_path_not_normalized';

  it('a link followed by .. is refused: the system would not land where the path reads', async () => {
    // `exit/../config` reads as WS/config; POSIX resolves `..` AFTER the link,
    // so the write would land in repo/.git/config. Refused everywhere, before
    // any system call, and git's data is untouched.
    await symlink(join(WS, 'repo', '.git', 'hooks'), join(WS, 'exit'), 'junction');
    const before = await tree(WS);
    await expect(
      guarded.writeFile(await scope(), `${join(WS, 'exit')}${sep}..${sep}config`, 'NEW'),
    ).rejects.toMatchObject({ code: NOT_NORMALIZED });
    expect(await readFile(join(WS, 'repo', '.git', 'config'), 'utf8')).toBe('ORIGINAL');
    expect(await tree(WS)).toEqual(before);
  });

  const SHAPES: Array<[string, () => string]> = [
    ['a relative path', () => 'a.txt'],
    ['a "." segment', () => `${WS}${sep}.${sep}a.txt`],
    ['a doubled separator', () => `${WS}${sep}${sep}a.txt`],
    ['a trailing separator', () => `${WS}${sep}d${sep}`],
    ...(WIN
      ? [['forward slashes', () => `${WS.replace(/\\/g, '/')}/a.txt`] as [string, () => string]]
      : []),
  ];

  it.each(SHAPES)(
    '%s is refused by every guarded write, named, and nothing is written',
    async (_, make) => {
      const p = make();
      expect(resolve(p), 'the case is a real non-normalized form').not.toBe(p);
      const s = await scope();
      const before = await tree(WS);
      for (const call of [
        () => guarded.writeFile(s, p, 'X'),
        () => guarded.mkdir(s, p, { recursive: true }),
        () => guarded.rename(s, join(WS, 'src.txt'), p),
        () => guarded.rename(s, p, join(WS, 'moved.txt')),
        () => guarded.copyFile(s, join(WS, 'src.txt'), p),
        () => guarded.link(s, join(WS, 'src.txt'), p),
        () => guarded.unlink(s, p),
        () => guarded.openExclusive(s, p),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: NOT_NORMALIZED,
          message: expect.stringContaining(resolve(p)),
        });
      }
      expect(await tree(WS)).toEqual(before);
    },
  );

  it('the paths the writers build pass: a normalized path is written as before', async () => {
    const s = await scope();
    const p = join(WS, 'n', 'a.txt');
    expect(resolve(p)).toBe(p);
    await guarded.mkdir(s, join(WS, 'n'), { recursive: true });
    await guarded.writeFile(s, p, 'N');
    expect(await readFile(p, 'utf8')).toBe('N');
    // Every writer, through its own resolution (file_write, file_edit,
    // file_move, Office, voice, PDF, skill_file_write), is exercised by the
    // "names that are not .git stay writable" cases above and by its suite.
  });
});

describe('a guarded write never lands outside its scope @cap:travailler-sur-des-fichiers/moteur', () => {
  it('a scope is built from the context only: no workspace, no scope', async () => {
    await expect(writeScopeOf({ workspaces: [] })).rejects.toMatchObject({
      code: 'workspace_not_configured',
    });
    await expect(writeScopeOf({})).rejects.toMatchObject({ code: 'workspace_not_configured' });
    // A skill the agent does not hold gives no scope either.
    await expect(writeScopeOf(ctx(), { skill: 'not-mine' })).rejects.toMatchObject({
      code: 'skill_not_assigned',
    });
  });

  it('a guarded write cannot be called without a scope built by writeScopeOf (checked by tsc)', () => {
    // Never run: `pnpm typecheck` compiles this file, and an `@ts-expect-error`
    // that no longer meets an error fails it.
    const typeOnly = (): void => {
      // @ts-expect-error a bare list of folders is not a WriteScope
      void guarded.writeFile([WS], join(WS, 'a.txt'), 'X');
      // @ts-expect-error no scope at all
      void guarded.mkdir(join(WS, 'd'));
      // @ts-expect-error a scope built by hand, not by writeScopeOf
      void guarded.unlink({ roots: [WS] }, join(WS, 'a.txt'));
    };
    expect(typeof typeOnly).toBe('function');
  });

  it('a path under no root of the scope is refused by every guarded write, named', async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'nodal-gitguard-out-')));
    try {
      const s = await scope();
      const target = join(elsewhere, 'a.txt');
      await expect(guarded.writeFile(s, target, 'X')).rejects.toMatchObject({
        code: OUTSIDE,
        message: expect.stringContaining('outside the folders this write may change'),
      });
      await expect(guarded.mkdir(s, join(elsewhere, 'd'))).rejects.toMatchObject({ code: OUTSIDE });
      await expect(guarded.copyFile(s, join(WS, 'src.txt'), target)).rejects.toMatchObject({
        code: OUTSIDE,
      });
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('a link inside the workspace whose target leaves the scope: the write is refused, nothing lands there', async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'nodal-gitguard-out-')));
    try {
      // A junction under Windows (no privilege needed), a directory link elsewhere.
      await symlink(elsewhere, join(WS, 'exit'), 'junction');
      await expect(
        guarded.writeFile(await scope(), join(WS, 'exit', 'a.txt'), 'X'),
      ).rejects.toMatchObject({
        code: OUTSIDE,
        message: expect.stringContaining(join(WS, 'exit')),
      });
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('the skill scope covers the skill folder, not the workspace', async () => {
    const s = await writeScopeOf(ctx(), { skill: 'demo' });
    await expect(guarded.writeFile(s, join(WS, 'a.txt'), 'X')).rejects.toMatchObject({
      code: OUTSIDE,
    });
    await guarded.writeFile(s, join(SKILLS, 'demo', 'note.md'), 'S');
    expect(await readFile(join(SKILLS, 'demo', 'note.md'), 'utf8')).toBe('S');
  });
});
