// checkpoint-wiring.test.ts — l'instantané est-il RÉELLEMENT pris avant une
// écriture, par le vrai executeTool ?
//
// Deux fois dans ce chantier, un test vert n'a rien prouvé parce qu'il exerçait
// la fonction et non le câblage : la garde de sandbox appelée directement, puis
// `preflight` déclaré par un faux outil. Les deux fois, retirer le branchement
// laissait la suite verte, et c'est une review qui l'a vu.
//
// Ce fichier attaque donc le câblage en premier : quels outils sont marqués,
// est-ce que l'instantané tombe une fois par tour, et est-ce qu'un échec REFUSE
// l'écriture au lieu de la laisser passer sans filet.

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';

// ── Un git qui PEND, pour que la borne tombe à coup sûr (#586) ──────────────
//
// Les deux tests du refus (#245) posaient la borne à 1 ms sur un vrai `git` et
// PARIAIENT qu'il la dépasserait. Une machine chargée gagnait parfois la
// course : `execFile` arme son minuteur après le lancement, et un git qui a
// fini avant que la boucle n'exécute ce minuteur est un succès. Le CI de #582
// l'a vu (`expected 'success' to be 'error'`). Le paquet checkpoints a connu la
// même course le 20/09 et l'a réglée ainsi (failure-timeout.test.ts) : on ne
// rend plus la BORNE minuscule, on rend le TRAVAIL infini.
//
// Le dépassement reste RÉEL : c'est la vraie machinerie d'`execFile` qui arme
// le minuteur avec la borne que le code lui passe, tue l'enfant et rend
// l'erreur `killed` que `qualifyFailure` classe. Seul change le programme qui
// pend : à la demande, un appel à git lance un processus Node qui ne rend
// jamais la main. Aucune vitesse de machine ne le fait finir avant la borne.
const etat = vi.hoisted(() => ({ gitPend: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const PEND = ['-e', 'setInterval(() => {}, 1000);'];
  type Rappel = (err: unknown, stdout: string, stderr: string) => void;
  const estGit = (file: string): boolean => /(^|[\\/])git(\.exe)?$/i.test(file);
  const lancer = (file: string, args: unknown, options: unknown, cb: Rappel): unknown =>
    etat.gitPend && estGit(file)
      ? (actual.execFile as never as (...a: unknown[]) => unknown)(
          process.execPath,
          PEND,
          options,
          cb,
        )
      : (actual.execFile as never as (...a: unknown[]) => unknown)(file, args, options, cb);
  const faux = ((...a: unknown[]) =>
    lancer(a[0] as string, a[1], a[2], a[3] as Rappel)) as unknown as typeof actual.execFile;
  // `checkpoints.ts` fait `promisify(execFile)` : sans ce symbole, la version
  // promise rendrait `stdout` seul au lieu de `{ stdout, stderr }`.
  Object.defineProperty(faux, promisify.custom, {
    value: (file: string, args: unknown, options: unknown) =>
      new Promise((resolve, reject) => {
        lancer(file, args, options, (err, stdout, stderr) => {
          if (err) reject(Object.assign(err as object, { stdout, stderr }));
          else resolve({ stdout, stderr });
        });
      }),
  });
  return { ...actual, execFile: faux };
});

/**
 * Large devant le temps qu'il faut pour tuer un processus, minuscule devant
 * l'éternité que le git qui pend promet : le verdict ne peut pas basculer.
 */
const BORNE_MS = 200;
import { mkdtemp, rm, writeFile, mkdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spinUpTestDb, seedMinimal } from '@nodal-agents/db/test-utils';
import type { TestDb } from '@nodal-agents/db/test-utils';
import { agents, jobCheckpoints, and, eq } from '@nodal-agents/db';
import { executeTool } from '../execute';
import { createSandbox, _setNodalProgramsSandboxForTests } from '@nodal-agents/sandbox';
import { listCheckpoints, ensureStore, restoreCheckpoint } from '@nodal-agents/checkpoints';
import { createToolRegistry } from '../registry';
import { registerBuiltins } from '../builtin';
import { officeMutationTargets } from '../builtin/office-ops';
import { fileWriteTool } from '../builtin/file-ops/file-write';
import { fileReadTool } from '../builtin/file-ops/file-read';
import { fileMoveTool } from '../builtin/file-ops/file-move';
import type { ApprovalRule, ExecuteOptions, ToolContext } from '../types';
import { autonomousRows } from './autonomy-rows-fixture';

let db: TestDb;
let seed: { userId: string; entityId: string; agentId: string; jobId: string };
let root: string;
let store: string;
let ws: string;

/**
 * LE registre des builtins, construit comme le runner le construit — la seule
 * source de « quels outils écrivent ». Voir le describe plus bas : la liste
 * était écrite à la main et avait déjà perdu un outil.
 */
const registry = createToolRegistry();
registerBuiltins(registry);
const mutatingTools = registry.list().filter((t) => t.mutatesWorkspace === true);
const mutatingNames = mutatingTools.map((t) => t.name).sort();

/**
 * Un input minimal VALIDE par outil mutant, indexé par NOM — même contrat que
 * dans `intent-wiring.test.ts` : un outil mutant sans entrée ici fait ÉCHOUER
 * le test en se nommant, jamais un skip.
 */
const MINIMAL_INPUT: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // Le représentant des vingt outils Office, qui partagent UN hook
  // d'intention (office-ops/index.ts) et passent par le même seam.
  docx_create: { path: 'rapport.docx', paragraphs: [{ text: 'Bonjour' }] },
  file_write: { path: 'nouveau.txt', content: 'x' },
  generate_speech: { text: 'x', path: 'audio.wav' },
  file_edit: { path: 'a-editer.txt', old_string: 'avant', new_string: 'apres' },
  file_move: { source: 'a-editer.txt', destination: 'deplace.txt' },
  // Un PDF rendu d'une page du dossier (#1082) : sa cible est le PDF écrit.
  render_pdf: { source: 'a-editer.txt', output: 'rendu.pdf' },
  run_command: { purpose: 'test', command: 'echo ok' },
  run_skill_script: { purpose: 'test', skill: 'skill-inexistante', script: 'scripts/x.js' },
  code_task: { purpose: 'test', provider: 'claude', task: 'ne rien faire', mode: 'write' },
};

// git reste sur l'HÔTE dans ce fichier : son git qui pend est une simulation
// de `node:child_process` (ci-dessus), qu'un git lancé dans le bac à sable ne
// traverserait pas. Le passage par le bac à sable est prouvé ailleurs
// (git-sandboxed.test.ts) ; ici, c'est le câblage du refus.
beforeAll(() => _setNodalProgramsSandboxForTests(createSandbox(null)));
afterAll(() => _setNodalProgramsSandboxForTests(undefined));

beforeAll(async () => {
  const res = await spinUpTestDb();
  db = res.db;
  seed = await seedMinimal(db);

  // Le fournisseur de CLI est coupé POUR CET AGENT : `code_task` échoue
  // aussitôt après l'instantané, sans lancer de CLI. L'instantané, lui, est
  // déjà pris — c'est précisément ce que le test constate.
  await db
    .update(agents)
    .set({ cliDefaults: { claude: { enabled: false } } })
    .where(eq(agents.id, seed.agentId));
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nodal-cpw-'));
  store = join(root, 'checkpoints');
  ws = join(root, 'ws');
  await mkdir(ws, { recursive: true });
});

afterEach(async () => {
  try {
    await rm(root, { recursive: true, force: true });
  } catch {
    /* jetable */
  }
});

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    db,
    entityId: seed.entityId,
    agentId: seed.agentId,
    jobId: seed.jobId,
    workspaces: [{ label: 'shared', path: ws }],
    checkpointsRoot: store,
    turn: 1,
    ...over,
  } as unknown as ToolContext;
}

const opts = {
  get approvalRules() {
    return autonomousRows(seed);
  },
  onApprovalRequired: async () => {},
} as never;

describe('quels outils sont marqués', () => {
  it('la liste des outils marqués vient du REGISTRE, jamais d’une liste à la main', () => {
    // Ce test remplace une boucle sur `[file_write, file_edit, run_command,
    // code_task]`, écrite à la main — et qui avait DÉJÀ oublié
    // `run_skill_script`, marqué mutant depuis run-skill-script.ts:200. La
    // suite restait verte : personne ne relit un test qui passe. Le registre
    // n'oublie pas, lui.
    expect(mutatingNames.length).toBeGreaterThan(0);
    expect(
      mutatingNames,
      'run_skill_script écrit dans le workspace et doit être photographié',
    ).toContain('run_skill_script');
  });

  it('ne marque PAS ceux qui n’écrivent pas', () => {
    // Le contrôle du correctif trop large. `attach_connector` exige une
    // approbation et ne touche aucun fichier : déduire le marqueur de la
    // configuration d'approbation aurait photographié celui-là et raté
    // file_write — exactement à l'envers. Les deux outils sont repris DU
    // registre, pas importés : ce qui est asserté est ce que le runner voit.
    for (const name of ['attach_connector', 'file_read']) {
      const tool = registry.get(name);
      expect(tool, `${name} n'est pas dans le registre`).toBeDefined();
      expect(
        tool?.mutatesWorkspace ?? false,
        `${name} est marqué alors qu'il n'écrit pas dans le workspace`,
      ).toBe(false);
    }
  });

  it('chaque outil marqué DU REGISTRE reçoit réellement un instantané', async () => {
    // Le marqueur n'est pas le filet : c'est `executeTool` qui photographie.
    // Chaque outil marqué passe donc par le VRAI seam et son workspace est
    // relu sur le disque. Un outil mutant ajouté demain rougit ici sans
    // qu'aucune liste ne soit à mettre à jour.
    // Les outils Office partagent un hook et un seam : un représentant
    // (docx_create) suffit, les autres ont leur propre hook et leur input.
    const covered = mutatingTools.filter(
      (t) => t.resolveMutationTargets !== officeMutationTargets || t.name === 'docx_create',
    );
    const sansInput = covered.map((t) => t.name).filter((name) => !(name in MINIMAL_INPUT));
    expect(
      sansInput,
      `outils mutants sans input minimal dans MINIMAL_INPUT : ${sansInput.join(', ')} — ` +
        'ajoutez une entrée, ne les sautez pas',
    ).toEqual([]);

    const rules: ApprovalRule[] = mutatingNames.map((toolName) => ({
      id: `rule-${toolName}`,
      toolName,
      action: 'auto_approve',
      agentId: seed.agentId,
      entityId: seed.entityId,
    })) as ApprovalRule[];
    const approved: ExecuteOptions = {
      approvalRules: [...rules, ...autonomousRows(seed)],
      onApprovalRequired: async () => {},
    };

    for (const [i, tool] of covered.entries()) {
      const input = MINIMAL_INPUT[tool.name];
      if (!input) throw new Error(`input minimal manquant pour ${tool.name}`);

      // Un workspace ET un tour distincts par outil : le mémo par tour
      // (`checkpointedTurns`) rendrait sinon les quatre appels suivants
      // gratuits, et le test vert sans rien photographier.
      const cible = join(root, `mutant-${tool.name}`);
      await mkdir(cible, { recursive: true });
      await writeFile(join(cible, 'a-editer.txt'), 'avant');

      const res = await executeTool(
        tool,
        input,
        ctx({ workspaces: [{ label: 'shared', path: cible }] as never, turn: 10 + i }),
        approved,
      );
      expect(res.outcome, `${tool.name} s’est arrêté à l’approbation, pas au seam`).not.toBe(
        'awaiting_approval',
      );

      expect(
        (await listCheckpoints(store, cible)).length,
        `${tool.name} a écrit sans filet — aucun instantané pour son workspace`,
      ).toBeGreaterThan(0);
    }
  });
});

describe('le câblage dans executeTool', () => {
  it('prend un instantané AVANT que le fichier change', async () => {
    await writeFile(join(ws, 'existant.txt'), 'avant');

    const res = await executeTool(
      fileWriteTool as never,
      { path: 'nouveau.txt', content: 'apres' },
      ctx(),
      opts,
    );
    expect(res.outcome).toBe('success');

    const cps = await listCheckpoints(store, ws);
    expect(cps.length, "aucun instantané n'a été pris avant l'écriture").toBeGreaterThan(0);
    expect(cps[0]!.label).toContain('file_write');
  });

  it('ne prend PAS d’instantané pour un outil non marqué', async () => {
    await writeFile(join(ws, 'a.txt'), 'contenu');
    await executeTool(fileReadTool as never, { path: 'a.txt' }, ctx(), opts);
    expect(await listCheckpoints(store, ws)).toHaveLength(0);
  });

  it('un seul instantané par tour, pas un par appel', async () => {
    // Un tour avec huit éditions est UNE unité de travail. Huit instantanés
    // enterreraient celui qui sert.
    await executeTool(fileWriteTool as never, { path: 'a.txt', content: '1' }, ctx(), opts);
    await executeTool(fileWriteTool as never, { path: 'b.txt', content: '2' }, ctx(), opts);
    await executeTool(fileWriteTool as never, { path: 'c.txt', content: '3' }, ctx(), opts);

    expect(await listCheckpoints(store, ws)).toHaveLength(1);
  });

  it('reprend un instantané au tour suivant', async () => {
    await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: '1' },
      ctx({ turn: 1 }),
      opts,
    );
    await executeTool(
      fileWriteTool as never,
      { path: 'b.txt', content: '2' },
      ctx({ turn: 2 }),
      opts,
    );
    expect(await listCheckpoints(store, ws)).toHaveLength(2);
  });

  it('sans magasin configuré, l’écriture passe — sans prétendre à un filet', async () => {
    // Contextes légers (tests, tours de chat). Refuser là serait casser des
    // chemins qui n'ont jamais eu de filet et n'en promettent pas.
    const res = await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: 'x' },
      ctx({ checkpointsRoot: undefined }),
      opts,
    );
    expect(res.outcome).toBe('success');
  });

  it('REFUSE l’écriture quand l’instantané échoue', async () => {
    // Le contrat entier. Un filet qui échoue en silence est pire que pas de
    // filet : c'est celui que le propriétaire croyait avoir.
    //
    // Magasin rendu inutilisable : un chemin dont le parent est un FICHIER.
    const bloque = join(root, 'fichier-pas-dossier');
    await writeFile(bloque, 'je ne suis pas un dossier');

    const res = await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: 'x' },
      ctx({ checkpointsRoot: join(bloque, 'checkpoints') }),
      opts,
    );

    expect(res.outcome, "l'écriture est passée alors que l'instantané a échoué").toBe('error');
    if (res.outcome !== 'error') return;
    // Un magasin cassé n'est pas un dossier trop gros : le code le dit (#245).
    expect(res.error).toMatch(/^snapshot_failed: /);
    expect(res.error).toContain('"file_write" was refused rather than run without a way back.');
  });
});

describe('le refus NOMME sa cause @cap:executer-une-commande/moteur', () => {
  // Issue #245. Le 19/09/2026, `run_command` était refusé pour chaque agent
  // délégué avec `checkpoint_failed: ... Cause: git add timed out after 30000
  // ms`. Personne ne pouvait en déduire que 83 paquets de relecture (3,3 Go)
  // avaient été déballés dans le dossier partagé : les agents sont partis
  // chercher une panne, puis ont rendu la main sur un `ask_user`.
  //
  // La borne est injectée par l'environnement et l'arbre est RÉEL : le
  // dépassement est vrai, pas simulé. Un faux `execFile` prouverait que le
  // message se met en forme, et resterait vert le jour où la borne cesse de se
  // déclencher.

  /** Les règles qui laissent passer `run_command` jusqu'au filet. */
  const autoApprouve = (id: string): ExecuteOptions =>
    ({
      approvalRules: [
        {
          id,
          toolName: 'run_command',
          action: 'auto_approve',
          agentId: seed.agentId,
          entityId: seed.entityId,
        },
        ...autonomousRows(seed),
      ] as ApprovalRule[],
      onApprovalRequired: async () => {},
    }) as ExecuteOptions;

  it('un run_command refusé rend le code, les chiffres mesurés et le geste', async () => {
    const cible = join(root, 'shared');
    await mkdir(cible, { recursive: true });
    await writeFile(join(cible, 'gros.bin'), 'x'.repeat(4096));
    // Le magasin existe déjà, créé par un vrai git (comme après les tours
    // précédents) ; c'est le travail de l'instantané qui pend.
    await ensureStore(store);

    process.env['NODALAI_CHECKPOINT_TIMEOUT_MS'] = String(BORNE_MS);
    etat.gitPend = true;
    try {
      const outil = registry.get('run_command');
      expect(outil, "run_command n'est pas dans le registre").toBeDefined();

      const res = await executeTool(
        outil as never,
        { purpose: 'test', command: 'echo ok' },
        ctx({ workspaces: [{ label: 'shared', path: cible }] as never, turn: 501 }),
        autoApprouve('rule-run-command-245') as never,
      );

      expect(res.outcome, 'la commande est passée alors que le filet a échoué').toBe('error');
      if (res.outcome !== 'error') return;

      // La phrase ENTIÈRE. Un `toContain('snapshot_timeout')` laisserait passer
      // un message redevenu générique après les deux premiers mots.
      expect(res.error).toBe(
        `snapshot_timeout: the "shared" workspace (${cible}) holds 4 KB / 1 file, ` +
          `the safety snapshot cannot finish in ${BORNE_MS} ms; move or ignore the heavy folders. ` +
          `"run_command" was refused rather than run without a way back.`,
      );
    } finally {
      etat.gitPend = false;
      delete process.env['NODALAI_CHECKPOINT_TIMEOUT_MS'];
    }
  });

  it('écrit UNE ligne de journal avec le code et les mesures', async () => {
    // Le journal est la moitié du correctif : sans lui, un refus vu en
    // production reste un « ça échoue » qu'il faut reproduire pour comprendre.
    const cible = join(root, 'shared-journal');
    await mkdir(cible, { recursive: true });
    await writeFile(join(cible, 'a.txt'), 'x'.repeat(1024));

    const lignes: string[] = [];
    const erreurAvant = console.error;
    console.error = (...args: unknown[]) => {
      lignes.push(args.map(String).join(' '));
    };
    await ensureStore(store);
    process.env['NODALAI_CHECKPOINT_TIMEOUT_MS'] = String(BORNE_MS);
    etat.gitPend = true;
    try {
      await executeTool(
        registry.get('run_command') as never,
        { purpose: 'test', command: 'echo ok' },
        ctx({ workspaces: [{ label: 'shared', path: cible }] as never, turn: 502 }),
        autoApprouve('rule-run-command-245-log') as never,
      );
    } finally {
      etat.gitPend = false;
      console.error = erreurAvant;
      delete process.env['NODALAI_CHECKPOINT_TIMEOUT_MS'];
    }

    const refus = lignes.filter((l) => l.includes('CHECKPOINT_REFUSED'));
    expect(refus, 'aucune ligne de journal pour un refus de checkpoint').toHaveLength(1);
    expect(refus[0]).toContain('code=snapshot_timeout');
    expect(refus[0]).toContain(`limit_ms=${BORNE_MS}`);
    expect(refus[0]).toContain('bytes=1024');
    expect(refus[0]).toContain('files=1');
    expect(refus[0]).toContain('files_capped=false');
    expect(refus[0]).toContain('tool=run_command');
    expect(refus[0]).toContain(`job=${seed.jobId}`);
    expect(refus[0]).toContain('turn=502');
  });
});

describe('multi-workspace — le constat 1 de la review', () => {
  it('photographie le workspace VISÉ, pas seulement le premier', async () => {
    // Le câblage prenait ctx.workspaces[0].path, alors que file_write résout sa
    // cible par label. Un agent tenant [shared, autre] qui écrit dans `autre/`
    // obtenait un instantané de `shared` — l'écriture passait, et restaurer ne
    // rendait rien. Le test d'origine ne configurait qu'UN workspace : il ne
    // pouvait pas voir le défaut.
    const autre = join(root, 'autre');
    await mkdir(autre, { recursive: true });
    await writeFile(join(autre, 'cible.txt'), 'avant');

    const res = await executeTool(
      fileWriteTool as never,
      { path: 'autre/cible.txt', content: 'apres' },
      ctx({
        workspaces: [
          { label: 'shared', path: ws } as never,
          { label: 'autre', path: autre } as never,
        ],
      }),
      opts,
    );
    expect(res.outcome).toBe('success');

    const cps = await listCheckpoints(store, autre);
    expect(cps.length, "le workspace réellement écrit n'a pas été photographié").toBeGreaterThan(0);
  });

  it('couvre le second workspace même après avoir couvert le premier dans le même tour', async () => {
    // La clé de tour contenait le workspace choisi ; une fois `shared` couvert,
    // toute écriture suivante du tour était réputée protégée, y compris dans un
    // AUTRE workspace.
    const autre = join(root, 'autre2');
    await mkdir(autre, { recursive: true });
    const deux = [
      { label: 'shared', path: ws } as never,
      { label: 'autre2', path: autre } as never,
    ];

    await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: '1' },
      ctx({ workspaces: deux }),
      opts,
    );
    await executeTool(
      fileWriteTool as never,
      { path: 'autre2/b.txt', content: '2' },
      ctx({ workspaces: deux }),
      opts,
    );

    expect(
      (await listCheckpoints(store, autre)).length,
      'le second workspace est resté sans filet',
    ).toBeGreaterThan(0);
  });
});

describe('workspace injoignable — le constat 2 de la passe 2', () => {
  it("n'empêche PAS d'écrire dans un workspace sain", async () => {
    // Le correctif « photographier tous les workspaces » avait cree ce defaut :
    // un agent tenant [shared, archive] ne pouvait plus ecrire dans `shared`
    // parce que `archive` etait sur un disque demonte. L ecriture etait refusee
    // alors que sa cible reelle etait saine et deja couverte.
    const fantome = join(root, 'jamais-cree');
    // `shared/a.txt` : la cible est dans `shared`, le workspace sain. Un
    // `a.txt` nu visait `archive` (le seul workspace propre de l'agent), et
    // le « success » d'avant #1252 était le REFUS rendu par l'outil ; le seam
    // le refuse désormais avant tout, faute de pouvoir l'écrire.
    const res = await executeTool(
      fileWriteTool as never,
      { path: 'shared/a.txt', content: 'ok' },
      ctx({
        workspaces: [
          { label: 'shared', path: ws } as never,
          { label: 'archive', path: fantome } as never,
        ],
      }),
      opts,
    );
    expect(res.outcome, 'un workspace injoignable a bloque une ecriture saine').toBe('success');
    expect(
      (await listCheckpoints(store, ws)).length,
      'la cible saine reste couverte',
    ).toBeGreaterThan(0);
  });
});

// ─── P11 — la photo devient RETROUVABLE ──────────────────────────────────────
//
// Le sha ne vivait que dans une ligne de console. Ce qui est vérifié ici est la
// LIGNE relue en base, et que son sha est bien celui que le magasin porte —
// pas qu'une insertion a été tentée.

describe('job_checkpoints — la ligne du tour (P11)', () => {
  it('pose une ligne (travail, tour, dossier, sha) et le sha est celui du magasin', async () => {
    const res = await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: '1' },
      ctx({ turn: 41 }),
      opts,
    );
    expect(res.outcome).toBe('success');

    const lignes = await db
      .select()
      .from(jobCheckpoints)
      .where(and(eq(jobCheckpoints.jobId, seed.jobId), eq(jobCheckpoints.turn, 41)));
    expect(lignes).toHaveLength(1);
    expect(lignes[0]!.workspace).toBe(ws);

    const cps = await listCheckpoints(store, ws);
    expect(cps.length).toBeGreaterThan(0);
    expect(lignes[0]!.sha, 'la ligne ne pointe pas l instantané réellement pris').toBe(cps[0]!.sha);
  });

  it('la ligne porte COMBIEN DE TEMPS la photo a pris (#261)', async () => {
    // Sans cette durée, la montée d'un dossier vers la borne de 30 s de
    // `git add` n'existait nulle part : elle n'était calculée que sur le chemin
    // d'ÉCHEC, en mémoire, le temps de rendre la phrase du refus. Une photo qui
    // réussit en 24 secondes ne laissait aucune trace.
    const res = await executeTool(
      fileWriteTool as never,
      { path: 'chrono.txt', content: '1' },
      ctx({ turn: 71 }),
      opts,
    );
    expect(res.outcome).toBe('success');

    const lignes = await db
      .select()
      .from(jobCheckpoints)
      .where(and(eq(jobCheckpoints.jobId, seed.jobId), eq(jobCheckpoints.turn, 71)));
    expect(lignes).toHaveLength(1);

    const ms = lignes[0]!.snapshotMs;
    // MESURÉE, pas laissée à NULL : c'est tout l'objet de la colonne. Un vrai
    // `git add` a tourné, donc la durée est un entier positif ou nul, et
    // largement sous la minute pour un dossier de test.
    expect(ms, 'la photo n’a pas été chronométrée').not.toBeNull();
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms!).toBeGreaterThanOrEqual(0);
    expect(ms!).toBeLessThan(60_000);
  });

  it('une seule ligne pour trois écritures du même tour', async () => {
    await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: '1' },
      ctx({ turn: 42 }),
      opts,
    );
    await executeTool(
      fileWriteTool as never,
      { path: 'b.txt', content: '2' },
      ctx({ turn: 42 }),
      opts,
    );
    await executeTool(
      fileWriteTool as never,
      { path: 'c.txt', content: '3' },
      ctx({ turn: 42 }),
      opts,
    );

    const lignes = await db
      .select()
      .from(jobCheckpoints)
      .where(and(eq(jobCheckpoints.jobId, seed.jobId), eq(jobCheckpoints.turn, 42)));
    expect(lignes).toHaveLength(1);
  });

  it('un tour dont l arbre n a pas bougé porte le sha de l instantané EXISTANT', async () => {
    // `snapshot` rend null quand rien n a change : sans reprise du sha de tete,
    // ce tour n aurait aucune ligne — et l ecran ne pourrait rien comparer alors
    // que l etat d avant est parfaitement connu.
    //
    // Deux tours qui ecrivent chacun un `.log` — un motif que le magasin EXCLUT
    // (voir EXCLUDES dans checkpoints.ts). L arbre de travail change donc, mais
    // l arbre PHOTOGRAPHIE reste identique : exactement le cas ou `snapshot`
    // rend null. Deux noms distincts parce qu ecraser un fichier existant
    // passerait par la porte d approbation et n executerait rien.
    await executeTool(
      fileWriteTool as never,
      { path: 'un.log', content: 'a' },
      ctx({ turn: 51 }),
      opts,
    );
    await executeTool(
      fileWriteTool as never,
      { path: 'deux.log', content: 'b' },
      ctx({ turn: 52 }),
      opts,
    );

    const ligne = async (turn: number) =>
      db
        .select()
        .from(jobCheckpoints)
        .where(and(eq(jobCheckpoints.jobId, seed.jobId), eq(jobCheckpoints.turn, turn)));

    const t51 = await ligne(51);
    const t52 = await ligne(52);
    expect(t51).toHaveLength(1);
    expect(t52, 'un tour sur un arbre inchangé est resté sans ligne').toHaveLength(1);
    // Le second instantané n a rien réenregistré : les deux tours pointent le
    // même commit, qui EST l état d avant des deux.
    expect(t52[0]!.sha).toBe(t51[0]!.sha);
    expect(await listCheckpoints(store, ws)).toHaveLength(1);
  });

  it('sans numéro de tour, AUCUNE ligne — un diff « du tour » n aurait pas de sens', async () => {
    const avant = await db
      .select()
      .from(jobCheckpoints)
      .where(eq(jobCheckpoints.jobId, seed.jobId));
    const res = await executeTool(
      fileWriteTool as never,
      { path: 'sans-tour.txt', content: '1' },
      ctx({ turn: undefined }),
      opts,
    );
    expect(res.outcome).toBe('success');
    // L instantané, lui, est bien pris : c est la LIGNE qui n a pas de sens.
    expect((await listCheckpoints(store, ws)).length).toBeGreaterThan(0);
    const apres = await db
      .select()
      .from(jobCheckpoints)
      .where(eq(jobCheckpoints.jobId, seed.jobId));
    expect(apres.length).toBe(avant.length);
  });

  it('une ligne par DOSSIER attaché sur le même tour', async () => {
    const autre = join(root, 'p11-autre');
    await mkdir(autre, { recursive: true });
    await executeTool(
      fileWriteTool as never,
      { path: 'a.txt', content: '1' },
      ctx({
        turn: 61,
        workspaces: [
          { label: 'shared', path: ws } as never,
          { label: 'p11-autre', path: autre } as never,
        ],
      }),
      opts,
    );
    const lignes = await db
      .select()
      .from(jobCheckpoints)
      .where(and(eq(jobCheckpoints.jobId, seed.jobId), eq(jobCheckpoints.turn, 61)));
    expect(lignes.map((l) => l.workspace).sort()).toEqual([autre, ws].sort());
  });
});

describe('file_move : l’instantané couvre les DEUX dossiers, par le vrai seam (#879) @cap:travailler-sur-des-fichiers/moteur', () => {
  // Le brief : un déplacement d'un dossier de l'agent à un autre se défait
  // comme toute écriture. Prouvé par `executeTool`, jamais par la fonction de
  // l'outil appelée seule : c'est le branchement qui fait le filet (en-tête de
  // ce fichier). Le contenu restauré est relu sur le disque, octet par octet.
  const OCTETS = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a, 0x80, 0x7f]);

  it('un fichier déplacé de docs vers archive revient à sa place, octets intacts', async () => {
    const docs = join(root, 'docs');
    const archive = join(root, 'archive');
    await mkdir(docs, { recursive: true });
    await mkdir(archive, { recursive: true });
    await writeFile(join(docs, 'scan.pdf'), OCTETS);
    // Un dossier vide n'a rien à photographier : la destination porte déjà
    // un fichier, comme un vrai dossier de classement.
    await writeFile(join(archive, 'index.md'), '# Archive');

    const res = await executeTool(
      fileMoveTool as never,
      { source: 'docs/scan.pdf', destination: 'archive/' },
      ctx({
        turn: 71,
        workspaces: [
          { label: 'docs', path: docs } as never,
          { label: 'archive', path: archive } as never,
        ],
      }),
      opts,
    );
    expect(res.outcome).toBe('success');
    expect(await readFile(join(archive, 'scan.pdf'))).toEqual(OCTETS);
    expect(await stat(join(docs, 'scan.pdf')).catch(() => null)).toBeNull();

    // Les deux dossiers ont leur instantané, pris AVANT l'appel et nommé par lui.
    const avantDocs = await listCheckpoints(store, docs);
    const avantArchive = await listCheckpoints(store, archive);
    expect(avantDocs.length, 'le dossier source a été vidé sans filet').toBe(1);
    expect(avantArchive.length, 'le dossier destination a été écrit sans filet').toBe(1);
    expect(avantDocs[0]!.label).toContain('file_move');

    // Restaurer le dossier source rend le fichier parti, octets intacts.
    await restoreCheckpoint(store, docs, avantDocs[0]!.sha);
    expect(await readFile(join(docs, 'scan.pdf'))).toEqual(OCTETS);
  });

  it('une copie qui remplace un fichier se défait : l’ancien contenu revient', async () => {
    // Dans un dossier de l'agent, remplacer ne demande rien : c'est
    // l'instantané qui le défait, et il doit donc avoir été pris AVANT.
    await writeFile(join(ws, 'export.bin'), OCTETS);
    await writeFile(join(ws, 'rapport.pdf'), 'ancienne version');
    const res = await executeTool(
      fileMoveTool as never,
      { source: 'export.bin', destination: 'rapport.pdf', copy: true, replace: true },
      // Un dossier de l'agent, pas `shared` : là, remplacer passerait par la porte.
      ctx({ turn: 72, workspaces: [{ label: 'dossier', path: ws }] as never }),
      opts,
    );
    expect(res.outcome).toBe('success');
    expect(await readFile(join(ws, 'rapport.pdf'))).toEqual(OCTETS);
    const cps = await listCheckpoints(store, ws);
    expect(cps.length).toBe(1);
    await restoreCheckpoint(store, ws, cps[0]!.sha);
    expect(await readFile(join(ws, 'rapport.pdf'), 'utf8')).toBe('ancienne version');
    expect(await readFile(join(ws, 'export.bin'))).toEqual(OCTETS);
  });
});
