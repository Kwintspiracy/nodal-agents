// start-sites.ts — QUI TIENT ce que le paquet démarre (#1265) : deux règles
// plates sur un vocabulaire déclaré ici. Chaque nom du vocabulaire est lui-même
// soumis aux règles ; ce n'est pas une liste d'exceptions.
//   Règle 1 : une primitive (spawn, fork, .listen) n'apparaît que dans la
//             déclaration d'un départ nommé, d'un départ joué jusqu'à sa fin,
//             ou dans JobProcessScope.
//   Règle 2 : l'appel d'un départ nommé n'apparaît que dans les arguments d'un
//             `own(`, dans JobProcessScope, ou dans un autre départ nommé.
// Le code est lu sans ses commentaires ni ses chaînes : un script d'un autre
// processus (le courtier, l'hôte) écrit en chaîne n'est pas un départ d'ici.

/** Les départs nommés : une primitive enveloppée en une chose qui se ferme. */
export const NAMED_STARTS = ['MxcBroker', 'startNodalProxy', 'openJobObjectContainer'] as const;
/** Joué jusqu'à sa fin : `taskkill` tue un arbre et sort, il ne tient rien. */
export const RUN_TO_END = ['killProcessTree'] as const;
/** L'autre propriétaire : le job, fermé à sa fin et à l'arrêt du runner. */
const JOB_OWNER = 'JobProcessScope';

export interface Site {
  file: string;
  line: number;
  rule: 'primitive' | 'named start' | 'declaration';
  what: string;
  /** Qui le tient ; `null` : personne, c'est une violation. */
  heldBy: string | null;
}

/** Le code seul : commentaires, chaînes et expressions régulières en blanc, lignes gardées. */
export function codeOnly(src: string): string {
  let out = '';
  let prev = '';
  for (let i = 0; i < src.length; ) {
    const two = src.slice(i, i + 2);
    let end = i + 1;
    if (two === '//') end = src.indexOf('\n', i) < 0 ? src.length : src.indexOf('\n', i);
    else if (two === '/*') end = src.indexOf('*/', i + 2) + 2;
    else if (`'"\``.includes(src[i]!) || (src[i] === '/' && /^$|[(,=:[!&|?{};]/.test(prev))) {
      const q = src[i]!;
      let depth = 0;
      let inClass = false;
      for (end = i + 1; end < src.length; end++) {
        const ch = src[end];
        if (ch === '\\') end++;
        else if (q === '`' && (ch === '{' || ch === '}') && (depth > 0 || src[end - 1] === '$'))
          depth += ch === '{' ? 1 : -1;
        else if (q === '/' && (ch === '[' || ch === ']')) inClass = ch === '[';
        else if (ch === q && depth === 0 && !inClass) break;
      }
      end++;
    } else {
      out += src[i];
      if (!/\s/.test(src[i]!)) prev = src[i]!;
      i++;
      continue;
    }
    out += src.slice(i, end).replace(/[^\n]/g, ' ');
    i = end;
  }
  return out;
}

/** La fin de la parenthèse ou de l'accolade ouverte à `open`. */
function closing(code: string, open: number): number {
  const [o, c] = code[open] === '(' ? ['(', ')'] : ['{', '}'];
  for (let i = open, depth = 0; i < code.length; i++) {
    if (code[i] === o) depth++;
    else if (code[i] === c && --depth === 0) return i;
  }
  return code.length;
}

type Range = { file: string; from: number; to: number; name: string };

/** Le corps de la déclaration de `name` (classe, ou fonction après ses paramètres). */
function declaration(file: string, code: string, name: string): Range | null {
  const m = new RegExp(`\\b(class|function)\\s+${name}\\b`).exec(code);
  if (!m) return null;
  const params = m[1] === 'function' ? closing(code, code.indexOf('(', m.index)) : m.index;
  const body = code.indexOf('{', params);
  return { file, from: m.index, to: closing(code, body), name };
}

export function startSites(sources: ReadonlyArray<{ file: string; source: string }>): Site[] {
  const files = sources.map(({ file, source }) => ({ file, source, code: codeOnly(source) }));
  const decl = (name: string): Range[] =>
    files.flatMap((f) => declaration(f.file, f.code, name) ?? []);
  const named = NAMED_STARTS.flatMap(decl);
  const runToEnd = RUN_TO_END.flatMap(decl);
  const job = decl(JOB_OWNER);
  // Un nom du vocabulaire a UNE déclaration, sinon la règle ne garde rien.
  const sites: Site[] = [...NAMED_STARTS, ...RUN_TO_END, JOB_OWNER]
    .filter((name) => decl(name).length !== 1)
    .map((name) => ({ file: '-', line: 0, rule: 'declaration', what: name, heldBy: null }));
  for (const f of files) {
    const own: Range[] = [...f.code.matchAll(/\.own\s*\(/g)].map((m) => {
      const from = m.index + m[0].length - 1;
      return { file: f.file, from, to: closing(f.code, from), name: 'own(' };
    });
    const inside = (at: number, ranges: Range[]): string | null =>
      ranges.find((r) => r.file === f.file && r.from <= at && at <= r.to)?.name ?? null;
    const line = (at: number): number => f.code.slice(0, at).split('\n').length;
    const push = (at: number, rule: Site['rule'], what: string, heldBy: string | null): number =>
      sites.push({ file: f.file, line: line(at), rule, what, heldBy });
    // Les primitives : celles importées de child_process sous leur nom local, et `.listen(`.
    // Le module atteint autrement (espace de noms, require, import()) ne se lit pas : rouge.
    const cp = `\\s*['"](?:node:)?child_process['"]`;
    const inCode = (re: string): RegExpExecArray[] =>
      [...f.source.matchAll(new RegExp(re, 'g'))].filter((m) => f.code[m.index] !== ' ');
    const imports = inCode(`import\\s*(?:type\\s*)?\\{([^}]*)\\}\\s*from${cp}`);
    const byName = (at: number): boolean =>
      imports.some((i) => i.index <= at && at < i.index + i[0].length);
    for (const m of inCode(`\\b(?:from|require\\s*\\(|import\\s*\\()${cp}`))
      if (!byName(m.index))
        push(m.index, 'primitive', 'child_process reached other than by a named import', null);
    const locals = imports
      .flatMap((m) => m[1]!.split(','))
      .map((s) => s.trim().split(/\s+as\s+/))
      .filter(([n]) => n === 'spawn' || n === 'fork')
      .map((p) => `(?<![.\\w])${p[p.length - 1]}\\s*\\(`);
    for (const m of f.code.matchAll(new RegExp([...locals, '\\.listen\\s*\\('].join('|'), 'g')))
      push(m.index, 'primitive', m[0], inside(m.index, [...named, ...runToEnd, ...job]));
    const call = new RegExp(`(?<![\\w.])(?:new\\s+)?(${NAMED_STARTS.join('|')})\\s*\\(`, 'g');
    for (const m of f.code.matchAll(call)) {
      if (/(class|function)\s+$/.test(f.code.slice(0, m.index))) continue; // sa déclaration
      const others = named.filter((r) => r.name !== m[1]);
      push(m.index, 'named start', m[0], inside(m.index, [...own, ...job, ...others]));
    }
  }
  return sites;
}
