// config-writers.test.ts — nothing in the CLI or the web writes config.json
// but the one writer (packages/shared/src/nodal-config-file.ts).
//
// Review of #1251, pass 2: three writers of config.json each read it, kept
// the object, and wrote it back whole later, outside any common lock — the
// CLI's `writeConfig` (from `up`, `init`, and `readConfig`'s own migrations)
// and the dashboard's `mergeNodalaiConfig`. A settings save during a start
// erased the database password `up` had just written. They now all go through
// `updateNodalConfig`: short lock, re-read under it, a mutation of what was
// read, a whole file renamed into place. This guard makes a new direct write
// visible: it reads every source of apps/cli and apps/web as TypeScript and
// refuses a file-writing call whose arguments name config.json — by its name,
// `CONFIG_FILE`, `NODALAI_CONFIG_PATH`, or the old `configFile` parameter.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { listSourceFiles } from '../architecture';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SOURCE = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];

/** Calls that create, replace or extend a file. */
const WRITES: ReadonlySet<string> = new Set([
  'writeFileSync',
  'writeFile',
  'appendFileSync',
  'appendFile',
  'renameSync',
  'rename',
  'copyFileSync',
  'copyFile',
  'cpSync',
  'createWriteStream',
  'createFileExclusive',
]);

/** What names Nodal's config.json in an argument. */
const NAMES_CONFIG = /config\.json|\bCONFIG_FILE\b|\bNODALAI_CONFIG_PATH\b|\bconfigFile\b/;

/** Shipped sources: not tests, not fixtures. */
function shippedSources(dir: string): string[] {
  return listSourceFiles(dir, { extensions: SOURCE }).filter((p) => {
    const rel = relative(dir, p);
    return !/(^|[\\/])(tests|__tests__|fixtures)[\\/]/.test(rel) && !/\.test\.[^.]+$/.test(p);
  });
}

/** The direct writes of config.json in `source`, as `line: call`. */
export function configWrites(source: string, fileName = 'x.ts'): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : '';
      if (WRITES.has(name) && node.arguments.some((a) => NAMES_CONFIG.test(a.getText(file)))) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        found.push(`${line}: ${node.getText(file).split('\n')[0]}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('configWrites', () => {
  it('finds the direct writes the two apps used to make', () => {
    const found = configWrites(
      [
        "writeFileSync(configFile, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });",
        "writeFileSync(NODALAI_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf-8');",
        'fs.renameSync(staged, CONFIG_FILE);',
        "await writeFile(join(home, 'config.json'), text);",
      ].join('\n'),
    );
    expect(found.map((f) => f.split(':')[0])).toEqual(['1', '2', '3', '4']);
  });

  it('leaves other files, and reads, alone', () => {
    expect(
      configWrites(
        [
          "await writeFile(path, text, 'utf8');",
          "readFileSync(CONFIG_FILE, 'utf-8');",
          'await updateConfig((cur) => ({ ...cur, ports }));',
          "writeFileSync(join(PID_DIR, 'processes.json'), body);",
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('config.json has one writer @cap:installer-et-demarrer/moteur', () => {
  const scanned = ['apps/cli/src', 'apps/web/src'].flatMap((d) =>
    shippedSources(join(REPO_ROOT, d)),
  );

  it('no source of the CLI or the web writes config.json directly', () => {
    const offenders: string[] = [];
    for (const path of scanned) {
      for (const w of configWrites(readFileSync(path, 'utf8'), path)) {
        offenders.push(`${relative(REPO_ROOT, path).split(sep).join('/')}:${w}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the scan reaches the two modules that used to write it', () => {
    const rel = scanned.map((p) => relative(REPO_ROOT, p).split(sep).join('/'));
    expect(rel).toEqual(
      expect.arrayContaining([
        'apps/cli/src/lib/config.ts',
        'apps/cli/src/commands/up.ts',
        'apps/cli/src/commands/init.ts',
        'apps/web/src/lib/cli-config.ts',
        'apps/web/src/lib/actions.ts',
      ]),
    );
  });
});
