// architecture.test.ts — les scanners d'invariants, prouvés sur des arbres
// temporaires plutôt que sur le dépôt (un scanner qui passe parce que le code
// est propre ne prouve pas qu'il détecte).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  scanForAgentSlugs,
  scanForUserFacingStrings,
  scanForDbDriverImports,
  formatViolations,
  scanForProjectKeyCopies,
  scanForMcpToolPrefixCopies,
  scanForNodalHomeCopies,
  scanForMutatingSpawnOutsideIntent,
  scanForDirectTerminalCompleted,
  scanForCompleteJobCallers,
  scanForTerminalSendOutsideOutbox,
  scanFilesForDeliverableTypeLiterals,
  scanForFsWritesOutsideGuard,
  scanForOwnServerByName,
  scanForEmbeddedDbClientNames,
  scanForWindowsDetachedSpawns,
  type Violation,
} from '../index';
import { mkdtempSourceTree } from '../source-files';

let dir: string;

beforeAll(() => {
  dir = mkdtempSourceTree('archi-');
  mkdirSync(join(dir, 'nested'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });

  writeFileSync(join(dir, 'clean.ts'), 'export const x = 1;\n');
  writeFileSync(
    join(dir, 'nested', 'slug.ts'),
    '// route vers tatooine quand dispo\nexport const y = 2;\n',
  );
  writeFileSync(join(dir, 'nested', 'prose.ts'), 'const m = "Sorry, I cannot do that";\n');
  writeFileSync(join(dir, 'driver.ts'), "import pg from 'pg';\n");
  // Un fixture de test cite légitimement un agent — ne doit PAS déclencher.
  writeFileSync(join(dir, 'tests', 'fixture.ts'), 'export const agent = "sherlock";\n');
  // Une copie de la règle d'identité de chemin (lettre de lecteur + slash) —
  // DOIT déclencher, quelle que soit la casse de la classe.
  writeFileSync(
    join(dir, 'nested', 'key-copy.ts'),
    "const isWin = (p: string) => /^[A-Za-z]:\\//i.test(p) || p.startsWith('//');\n",
  );
  // Un test de racine de disque (`[a-z]:$`) n'est PAS une copie de la règle —
  // ne doit pas déclencher.
  writeFileSync(
    join(dir, 'drive-root.ts'),
    'export const root = (s: string) => /^[a-z]:$/i.test(s);\n',
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('scanForAgentSlugs', () => {
  it('détecte un slug, y compris dans un commentaire', () => {
    const v = scanForAgentSlugs({ srcDir: dir });
    expect(v.some((x) => x.rule === 'slug:tatooine')).toBe(true);
  });

  it('ignore le répertoire tests — un fixture nomme légitimement un agent', () => {
    const v = scanForAgentSlugs({ srcDir: dir });
    expect(v.some((x) => x.file.includes('fixture'))).toBe(false);
  });

  it('ne déclenche pas sur un fichier propre', () => {
    const v = scanForAgentSlugs({ srcDir: dir });
    expect(v.some((x) => x.file.endsWith('clean.ts'))).toBe(false);
  });
});

describe('scanForUserFacingStrings', () => {
  it('détecte une phrase mise dans la bouche de l’agent', () => {
    const v = scanForUserFacingStrings({ srcDir: dir });
    expect(v.some((x) => x.file.includes('prose'))).toBe(true);
  });
});

describe('scanForDbDriverImports', () => {
  it('détecte un import de driver hors packages/db', () => {
    const v = scanForDbDriverImports({ srcDir: dir });
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe('db-driver-import');
  });
});

describe('formatViolations', () => {
  it('nomme fichier, ligne et règle — un message actionnable', () => {
    const text = formatViolations('Invariant 1', scanForAgentSlugs({ srcDir: dir }));
    expect(text).toContain('Invariant 1');
    expect(text).toMatch(/slug\.ts:\d+/);
    expect(text).toContain('slug:tatooine');
  });
});

describe('scanForMutatingSpawnOutsideIntent', () => {
  // Arbre à part : cette règle veut des fixtures qui écrivent sur le disque,
  // et les mélanger à celles des autres scanners rendrait leurs comptes exacts
  // (`toHaveLength(1)`) dépendants d'un fichier ajouté pour une autre raison.
  let tree: string;

  beforeAll(() => {
    tree = mkdtempSourceTree('archi-spawn-');
    for (const sub of ['engine', 'bad', 'allowed', 'runtime', 'tests']) {
      mkdirSync(join(tree, sub), { recursive: true });
    }
    // Propre : aucune façon de lancer un enfant.
    writeFileSync(join(tree, 'engine', 'pure.ts'), 'export const pur = (n: number) => n + 1;\n');
    // Fautive : un lanceur recopié à côté du seam d'intention.
    writeFileSync(join(tree, 'bad', 'inline.ts'), "const child = spawn('git', ['status']);\n");
    // Le lanceur légitime, celui que le package héberge et passe en skipFiles.
    writeFileSync(join(tree, 'allowed', 'process.ts'), 'const child = spawn(cli, args);\n');
    // L'autre empreinte, pour prouver que le motif passé est bien celui utilisé.
    writeFileSync(
      join(tree, 'runtime', 'other.ts'),
      'const turn = await binding.run({ prompt });\n',
    );
    // Un test cite légitimement un lanceur — ne doit PAS déclencher.
    writeFileSync(join(tree, 'tests', 'fixture.ts'), "const child = spawn('git', []);\n");
  });

  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it('détecte un lanceur hors des fichiers épargnés', () => {
    const v = scanForMutatingSpawnOutsideIntent(
      { srcDir: tree, skipFiles: ['allowed/process.ts'] },
      /\bspawn\(/,
    );
    expect(v).toHaveLength(1);
    expect(v[0]?.file).toContain('inline.ts');
    expect(v[0]?.rule).toBe('mutating-spawn-outside-intent');
  });

  it('c’est bien le skipFile qui épargne, pas la chance', () => {
    // Le contrôle du test précédent : sans la liste, le lanceur légitime
    // remonte lui aussi. Un `skipFiles` qui ne servirait à rien passerait
    // sinon inaperçu.
    const v = scanForMutatingSpawnOutsideIntent({ srcDir: tree }, /\bspawn\(/);
    expect(v.map((x) => x.file.split('\\').join('/').split('/').pop()).sort()).toEqual([
      'inline.ts',
      'process.ts',
    ]);
  });

  it('ignore le répertoire tests', () => {
    const v = scanForMutatingSpawnOutsideIntent({ srcDir: tree }, /\bspawn\(/);
    expect(v.some((x) => x.file.includes('fixture'))).toBe(false);
  });

  it('cherche le motif qu’on lui passe, jamais un motif figé', () => {
    const v = scanForMutatingSpawnOutsideIntent({ srcDir: tree }, /binding\.run\(/);
    expect(v).toHaveLength(1);
    expect(v[0]?.file).toContain('other.ts');
  });
});

describe('scanForFsWritesOutsideGuard (file tools write only through the .git guard)', () => {
  let tree: string;

  beforeAll(() => {
    tree = mkdtempSourceTree('archi-fs-write-');
    mkdirSync(join(tree, 'tests'), { recursive: true });
    const files: Record<string, string> = {
      // Every form that reaches a writer, one per file.
      'named.ts': "import { readFile, writeFile } from 'node:fs/promises';\n",
      'multiline.ts': "import {\n  stat,\n  rename,\n} from 'fs/promises';\n",
      'sync.ts': "import { mkdirSync, statSync } from 'node:fs';\n",
      'aliased.ts': "import { unlink as remove } from 'node:fs/promises';\n",
      'promises-member.ts': "import { promises as fsp } from 'node:fs';\n",
      'namespace.ts': "import * as fs from 'node:fs';\n",
      'default.ts': "import fs from 'fs';\n",
      'required.ts': "const fs = require('node:fs');\n",
      'dynamic.ts': "const fsp = await import('node:fs/promises');\n",
      // `open` is a writer WHATEVER the flag (Codex, #1252 pass 1): a computed
      // flag, a joined path, or `FileHandle.writeFile` are out of sight of a
      // scan of the call. Its import is what is refused.
      'open-computed.ts':
        "import { open } from 'node:fs/promises';\n" +
        'const h = await open(join(root, name), flags);\nawait h.writeFile(data);\n',
      'open-read-flag.ts':
        "import { open, stat } from 'node:fs/promises';\nconst h = await open(target, 'r');\n",
      'open-sync.ts': "import { openSync } from 'node:fs';\n",
      'write-stream.ts': "import { createWriteStream } from 'node:fs';\n",
      'reexport-star.ts': "export * from 'node:fs/promises';\n",
      'reexport-named.ts': "export { writeFile as save } from 'fs/promises';\n",
      // The whole module under another name, without an import (Codex, #1252
      // pass 2): a default re-export, and the built-in obtained at runtime.
      'reexport-default.ts': "export { default as fs } from 'node:fs';\n",
      'builtin-module.ts':
        "const fs = process.getBuiltinModule('fs');\nawait fs.promises.writeFile(p, d);\n",
      'builtin-module-computed.ts': 'const m = process.getBuiltinModule(name);\n',
      // What reads only: never reported.
      'reader.ts':
        "import { readFile, readlink, realpath, stat, lstat, opendir } from 'node:fs/promises';\n" +
        "import { createReadStream } from 'node:fs';\n" +
        "export { readFile } from 'node:fs/promises';\n",
      'type-only.ts': "import type { WriteStream } from 'node:fs';\n",
      'type-member.ts': "import { stat, type FileHandle } from 'node:fs/promises';\n",
      // The host of the guarded writes, spared by skipFiles.
      'guarded-fs.ts': "import { writeFile as fsWriteFile } from 'node:fs/promises';\n",
      // A test file sets up its tree with direct writes: its right.
      'setup.test.ts': "import { writeFile } from 'node:fs/promises';\n",
      'tests/fixture.ts': "import { writeFile } from 'node:fs/promises';\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(tree, name), text);
  });

  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  const names = (v: { file: string }[]) => v.map((x) => x.file.split(/[\\/]/).pop()).sort();

  it('reports every form that reaches a writer, and nothing that only reads', () => {
    const v = scanForFsWritesOutsideGuard({ srcDir: tree, skipFiles: ['guarded-fs.ts'] });
    expect(names(v)).toEqual([
      'aliased.ts',
      'builtin-module-computed.ts',
      'builtin-module.ts',
      'default.ts',
      'dynamic.ts',
      'multiline.ts',
      'named.ts',
      'namespace.ts',
      'open-computed.ts',
      'open-read-flag.ts',
      'open-sync.ts',
      'promises-member.ts',
      'reexport-default.ts',
      'reexport-named.ts',
      'reexport-star.ts',
      'required.ts',
      'sync.ts',
      'write-stream.ts',
    ]);
    const multiline = v.find((x) => x.file.endsWith('multiline.ts'));
    expect(multiline?.line).toBe(1);
    expect(multiline?.rule).toBe('fs-write-import-outside-guard');
  });

  it('it is skipFiles that spares the host, not luck', () => {
    const v = scanForFsWritesOutsideGuard({ srcDir: tree });
    expect(names(v)).toContain('guarded-fs.ts');
  });
});

describe('règles « une porte terminale, une sortie » (V&C T13)', () => {
  let tree: string;

  beforeAll(() => {
    tree = mkdtempSourceTree('archi-terminal-');
    mkdirSync(join(tree, 'job'), { recursive: true });
    mkdirSync(join(tree, 'tests'), { recursive: true });
    // La fautive : un `.set({ status: rootStatus })` ÉTALÉ sur plusieurs lignes.
    writeFileSync(
      join(tree, 'job', 'cron-direct.ts'),
      [
        'const claimed = await db',
        '  .update(agentJobs)',
        '  .set({',
        '    status: rootStatus,',
        '    completedAt: new Date(),',
        '  })',
        '  .where(eq(agentJobs.id, id));',
        '',
      ].join('\n'),
    );
    // Les faux positifs à laisser PASSER : touchJob, saveCheckpoint,
    // setJobStatus (`status: to`), failJob (`status: \'failed\'`).
    writeFileSync(
      join(tree, 'job', 'benign.ts'),
      [
        'await db.update(agentJobs).set({ updatedAt: new Date() }).where(eq(agentJobs.id, id));',
        'await db.update(agentJobs).set({ messages, turn }).where(eq(agentJobs.id, id));',
        'await db.update(agentJobs).set({ status: to }).where(eq(agentJobs.id, id));',
        "await db.update(agentJobs).set({ status: 'failed', error }).where(eq(agentJobs.id, id));",
        '',
      ].join('\n'),
    );
    // L'écriture légitime, à épargner par skipFiles.
    writeFileSync(
      join(tree, 'job', 'state.ts'),
      "const rows = await db.update(agentJobs).set({ status: 'completed' }).returning();\n",
    );
    // Un appelant de completeJob hors primitive, et l'appel interne à épargner.
    writeFileSync(join(tree, 'job', 'caller.ts'), 'await completeJob(db, jobId, text);\n');
    writeFileSync(
      join(tree, 'job', 'finalize.ts'),
      'const landed = await completeJob(tx, jobId, t);\n',
    );
    // Des envois de canal : un hors allowlist, un sur allowlist.
    writeFileSync(
      join(tree, 'job', 'direct-send.ts'),
      'await getAdapter(channel).sendText(c, id, t);\n',
    );
    writeFileSync(join(tree, 'job', 'notify.ts'), 'await adapter.sendText(creds, chatId, text);\n');
    // Un fichier de tests, ignoré par défaut.
    writeFileSync(
      join(tree, 'tests', 'fixture.ts'),
      "db.update(agentJobs).set({ status: 'completed' });\n",
    );
    // La primitive fautive : un littéral de type de livrable.
    writeFileSync(
      join(tree, 'job', 'primitive-bad.ts'),
      "if (type === 'office_file') { return 1; }\n// code_projects sans guillemets : pas un littéral\n",
    );
    writeFileSync(join(tree, 'job', 'primitive-ok.ts'), 'const v = getVerifier(type);\n');
  });

  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it('détecte une écriture terminale directe étalée sur plusieurs lignes, avec sa ligne de départ', () => {
    const v = scanForDirectTerminalCompleted({ srcDir: tree, skipFiles: ['job/state.ts'] });
    expect(v.map((x) => x.file.split(/[\\/]/).pop())).toEqual(['cron-direct.ts']);
    expect(v[0]?.line).toBe(2);
    expect(v[0]?.rule).toBe('no-direct-terminal-completed');
  });

  it('laisse passer touchJob / saveCheckpoint / setJobStatus / failJob, épargne le skipFile, ignore tests/', () => {
    const v = scanForDirectTerminalCompleted({ srcDir: tree, skipFiles: ['job/state.ts'] });
    expect(v.some((x) => x.file.endsWith('benign.ts'))).toBe(false);
    expect(v.some((x) => x.file.endsWith('state.ts'))).toBe(false);
    expect(v.some((x) => x.file.includes('fixture'))).toBe(false);
    // Sans le skipFile, l'écriture légitime est vue : c'est bien lui qui l'épargne.
    const all = scanForDirectTerminalCompleted({ srcDir: tree });
    expect(all.some((x) => x.file.endsWith('state.ts'))).toBe(true);
  });

  it('détecte un appelant de completeJob hors des fichiers épargnés', () => {
    const v = scanForCompleteJobCallers({ srcDir: tree, skipFiles: ['job/finalize.ts'] });
    expect(v.map((x) => x.file.split(/[\\/]/).pop())).toEqual(['caller.ts']);
  });

  it('détecte un envoi de canal hors allowlist, et épargne l’allowlist', () => {
    const v = scanForTerminalSendOutsideOutbox({ srcDir: tree, skipFiles: ['job/notify.ts'] });
    expect(v.map((x) => x.file.split(/[\\/]/).pop())).toEqual(['direct-send.ts']);
    expect(v[0]?.rule).toBe('no-terminal-send-outside-outbox');
  });

  it('détecte un littéral de type de livrable dans la primitive, pas un mot sans guillemets', () => {
    const bad = scanFilesForDeliverableTypeLiterals([join(tree, 'job', 'primitive-bad.ts')]);
    expect(bad).toHaveLength(1);
    expect(bad[0]?.line).toBe(1);
    const ok = scanFilesForDeliverableTypeLiterals([join(tree, 'job', 'primitive-ok.ts')]);
    expect(ok).toEqual([]);
  });
});

describe('scanForProjectKeyCopies', () => {
  it('détecte une copie de la règle « lettre de lecteur ⇒ casse repliée »', () => {
    const v = scanForProjectKeyCopies({ srcDir: dir });
    expect(v.map((x) => x.rule)).toEqual(['project-key-copy']);
    expect(v[0]?.file).toContain('key-copy.ts');
  });

  it('laisse passer un test de racine de disque, qui n’est pas une identité', () => {
    const v = scanForProjectKeyCopies({ srcDir: dir });
    expect(v.some((x) => x.file.includes('drive-root'))).toBe(false);
  });

  it('épargne le fichier qui héberge la règle quand il est passé en skipFiles', () => {
    const v = scanForProjectKeyCopies({ srcDir: dir, skipFiles: ['nested/key-copy.ts'] });
    expect(v).toEqual([]);
  });
});

describe('scanForMcpToolPrefixCopies (#661)', () => {
  let own: string;
  beforeAll(() => {
    own = mkdtempSourceTree('archi-prefix-');
    mkdirSync(join(own, 'ui'), { recursive: true });
    writeFileSync(
      join(own, 'prefix.ts'),
      "export const p = (s: string) => s.replace(/[^a-z0-9]+/gi, '_').toLowerCase();\n",
    );
    writeFileSync(
      join(own, 'ui', 'mirror.tsx'),
      'const m = (s: string) => s.toLowerCase().replace(/[^A-Za-z0-9]/g, "_");\n',
    );
    // An agent's assign_* name replaces hyphens only: another rule, not a copy.
    writeFileSync(
      join(own, 'assign.ts'),
      "export const t = (slug: string) => `assign_${slug.replace(/-/g, '_')}`;\n",
    );
    // A kebab slug is not a tool prefix either.
    writeFileSync(
      join(own, 'kebab.ts'),
      "export const k = (s: string) => s.replace(/[^a-z0-9]+/g, '-');\n",
    );
    // Review pass 2 of #663: the forms the first fingerprint missed.
    writeFileSync(
      join(own, 'portal.mjs'),
      "export const p = (s) => s.replace(/[^a-z0-9]+/gi, '_').toLowerCase();\n",
    );
    writeFileSync(
      join(own, 'word.ts'),
      "export const w = (s: string) => s.replace(/\\W+/g, '_').toLowerCase();\n",
    );
    writeFileSync(
      join(own, 'not-word.ts'),
      "export const n = (s: string) => s.replace(/[^\\w]/g, '_');\n",
    );
    // The copy tool-availability.ts carried: hyphens only, on a server slug.
    writeFileSync(
      join(own, 'server-names.ts'),
      "export const x = (r: { serverSlug: string }) => r.serverSlug.replace(/-/g, '_');\n",
    );
    // A file name keeps dots and dashes: another rule, not a copy.
    writeFileSync(
      join(own, 'log-name.ts'),
      "export const f = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');\n",
    );
  });
  afterAll(() => rmSync(own, { recursive: true, force: true }));

  it('finds every copy, whatever the case of the class or the flags', () => {
    const v = scanForMcpToolPrefixCopies({ srcDir: own });
    expect(v.map((x) => x.file.split(/[\\/]/).pop()).sort()).toEqual([
      'mirror.tsx',
      'not-word.ts',
      'portal.mjs',
      'prefix.ts',
      'server-names.ts',
      'word.ts',
    ]);
    expect(v.every((x) => x.rule === 'mcp-tool-prefix-copy')).toBe(true);
  });

  it('spares the file that hosts the rule when passed in skipFiles', () => {
    const v = scanForMcpToolPrefixCopies({
      srcDir: own,
      skipFiles: [
        'prefix.ts',
        'ui/mirror.tsx',
        'portal.mjs',
        'word.ts',
        'not-word.ts',
        'server-names.ts',
      ],
    });
    expect(v).toEqual([]);
  });
});

describe('scanForNodalHomeCopies (NODALAI_HOME)', () => {
  let own: string;
  beforeAll(() => {
    own = mkdtempSourceTree('archi-home-');
    // Les trois guillemets, chacun dans le calcul que le dépôt recopiait.
    writeFileSync(join(own, 'single.ts'), "const d = join(homedir(), '.nodalai', 'logs');\n");
    writeFileSync(join(own, 'double.ts'), 'const d = join(homedir(), ".nodalai");\n');
    writeFileSync(join(own, 'tick.tsx'), 'const d = path.join(home, `.nodalai`);\n');
    // Un message et un commentaire nomment le dossier sans le calculer.
    writeFileSync(
      join(own, 'message.ts'),
      "// lit ~/.nodalai/config.json\nthrow new Error('missing ~/.nodalai/config.json');\n",
    );
    writeFileSync(join(own, 'host.ts'), "const DEFAULT_DIR_NAME = '.nodalai';\n");
  });
  afterAll(() => rmSync(own, { recursive: true, force: true }));

  it('finds a hand-built home path under every quote, and not a path written in prose', () => {
    const v = scanForNodalHomeCopies({ srcDir: own, skipFiles: ['host.ts'] });
    expect(v.map((x) => `${x.file.split(/[\\/]/).pop()}:${x.line}`).sort()).toEqual([
      'double.ts:1',
      'single.ts:1',
      'tick.tsx:1',
    ]);
    expect(v.every((x) => x.rule === 'nodal-home-copy')).toBe(true);
  });

  it('reports the host file too when it is not skipped', () => {
    const v = scanForNodalHomeCopies({ srcDir: own });
    expect(v.some((x) => x.file.endsWith('host.ts'))).toBe(true);
  });
});

describe('scanForOwnServerByName (#1225: a server of the install is called on its address, never on a name)', () => {
  let tree: string;
  beforeAll(() => {
    tree = mkdtempSourceTree('archi-own-server-');
    const files: Record<string, string> = {
      // The host of a URL is what follows `//`, or the `@` of its credentials.
      'http.ts': 'const u = `http://localhost:${port}/api/health`;\n',
      'pg.ts': 'const u = `postgresql://user:${pw}@localhost:${port}/db`;\n',
      // Not the install's ports, or not by name: not aimed at.
      'literal.ts': "const u = 'http://localhost:11434/v1';\n",
      'address.ts': 'const u = `postgresql://user:${pw}@127.0.0.1:${port}/db`;\n',
      'mail.ts': "const who = 'root@localhost';\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(tree, name), text);
  });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it('reports the name in the host position, after `//` or after credentials', () => {
    const v = scanForOwnServerByName({ srcDir: tree });
    expect(v.map((x) => x.file.split(/[\\/]/).pop()).sort()).toEqual(['http.ts', 'pg.ts']);
    expect(v.every((x) => x.rule === 'own-server-by-name')).toBe(true);
  });
});

describe('scanForEmbeddedDbClientNames (#1258: the embedded database client is named in one function only)', () => {
  // The names are assembled here at run time, so that this file is not itself
  // a mention the repository-wide scan has to allow.
  const client = 'getPg' + 'Client';
  const create = 'create' + 'Database';
  const drop = 'drop' + 'Database';
  let tree: string;
  beforeAll(() => {
    tree = mkdtempSourceTree('archi-db-client-');
    const files: Record<string, string> = {
      'direct.ts': `const c = pg.${client}('postgres');\n`,
      'with-host.ts': `const c = pg.${client}(db, host);\n`,
      'multiline.ts': `const c = pg.${client}(\n  'postgres',\n  host,\n);\n`,
      'bound.ts': `const open = pg.${client}.bind(pg);\n`,
      'renamed.ts': `const { ${client}: open } = pg;\n`,
      'spread.ts': `const c = pg.${client}(...args);\n`,
      'optional.ts': `const c = pg.${client}?.('postgres');\n`,
      'computed.ts': `const c = pg['${client}']('postgres');\n`,
      'create.ts': `await pg.${create}(name);\n`,
      'drop.ts': `await pg.${drop}(name);\n`,
      'comment.ts': `// the package's ${client} connects to localhost\n`,
      'type.ts': `interface Source { ${client}(database: string, host: string): unknown }\n`,
      // Not caught: a name assembled at run time.
      'assembled.ts': "const c = pg['getPg' + 'Client']('postgres');\n",
      'other.ts': 'const c = installSession(port, password, name);\n',
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(tree, name), text);
  });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it('reports every mention of the names, whatever the syntax around them, and no other line', () => {
    const v = scanForEmbeddedDbClientNames({ srcDir: tree });
    expect(v.map((x) => `${x.file.split(/[\\/]/).pop()}:${x.line}`).sort()).toEqual([
      'bound.ts:1',
      'comment.ts:1',
      'computed.ts:1',
      'create.ts:1',
      'direct.ts:1',
      'drop.ts:1',
      'multiline.ts:1',
      'optional.ts:1',
      'renamed.ts:1',
      'spread.ts:1',
      'type.ts:1',
      'with-host.ts:1',
    ]);
    expect(v.every((x) => x.rule === 'embedded-db-client-name')).toBe(true);
  });
});

describe('the three repository-wide scanners read every kind of source the repository can execute', () => {
  // Written out here, not read from EXECUTABLE_SOURCE_EXTENSIONS: a kind
  // dropped from the constant must turn this red, not shrink the test with it.
  const KINDS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
  const client = 'getPg' + 'Client';
  const scanners: Array<{
    name: string;
    line: string;
    scan: (o: { srcDir: string }) => Violation[];
  }> = [
    {
      name: 'scanForOwnServerByName',
      line: 'const u = `http://localhost:${port}/api/health`;\n',
      scan: scanForOwnServerByName,
    },
    {
      name: 'scanForEmbeddedDbClientNames',
      line: `const c = pg.${client}('postgres');\n`,
      scan: scanForEmbeddedDbClientNames,
    },
    {
      name: 'scanForMcpToolPrefixCopies',
      line: "const p = (s) => s.replace(/[^a-z0-9]+/gi, '_');\n",
      scan: scanForMcpToolPrefixCopies,
    },
  ];
  const trees: string[] = [];
  afterAll(() => {
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  });

  it('one file of each kind, the same line in each: every scanner reports all eight', () => {
    const read: Record<string, string[]> = {};
    for (const { name, line, scan } of scanners) {
      const tree = mkdtempSourceTree('archi-kinds-');
      trees.push(tree);
      for (const kind of KINDS) writeFileSync(join(tree, `copy${kind}`), line);
      read[name] = scan({ srcDir: tree })
        .map((x) => x.file.split(/[\\/]/).pop() ?? '')
        .sort();
    }
    const all = KINDS.map((kind) => `copy${kind}`).sort();
    expect(read).toEqual({
      scanForOwnServerByName: all,
      scanForEmbeddedDbClientNames: all,
      scanForMcpToolPrefixCopies: all,
    });
  });
});

describe('scanForWindowsDetachedSpawns (#1274: nothing Nodal starts is detached on Windows)', () => {
  let tree: string;
  beforeAll(() => {
    tree = mkdtempSourceTree('archi-detached-');
    writeFileSync(
      join(tree, 'spawns.ts'),
      [
        'spawn(a, b, { detached: true });',
        'spawn(a, b, { detached: keep });',
        "spawn(a, b, { detached: process.platform === 'linux' });",
        'spawn(a, b, { detached:false });',
        "spawn(a, b, { detached: process.platform !== 'win32' });",
        "spawn(a, b, { detached: this.platform !== 'win32' });",
        'spawn(a, b, { detached: platform !== "win32" });',
        '// a comment saying `detached: true` is not code',
        ' * nor is a doc line with detached: true',
      ].join('\n'),
    );
  });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it('reports true, a variable and any other condition; not false, the Windows-false expression or a comment', () => {
    const v = scanForWindowsDetachedSpawns({ srcDir: tree });
    expect(v.map((x) => x.line)).toEqual([1, 2, 3]);
    expect(v.every((x) => x.rule === 'windows-detached-spawn')).toBe(true);
  });
});
