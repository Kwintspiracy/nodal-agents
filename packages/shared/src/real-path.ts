// real-path.ts — the real path of a path that may not exist yet. One function
// for every caller that COMPARES two spellings of a folder (the sandbox's
// refusals, the runner's job folder, the projects' roots), never for naming.
//
// Why one function. `realpathSync.native` resolves only what exists: an alias
// in an ancestor (a junction, a symbolic link, a Windows short name such as
// `RUNNER~1`) is resolved for a folder that exists and left as written for one
// that does not. A key built as "real if it exists, as written otherwise" thus
// gives two spellings of ONE folder two different keys as long as the folder
// does not exist, and one key once it does: a comparison that changes with
// the disk. The rule here does not: the nearest EXISTING ancestor is resolved,
// and the rest of the path is appended as written.
//
// What is probed (packages/tools markers-unc.test.ts): never `//server` alone
// (on Windows a synchronous network resolution that can wait on a server that
// is gone, and the caller's thread with it): the climb stops at the share.
// Never `C:` alone (the drive's current folder, not its root): `C:/` instead.
// Never the POSIX root `/`.
//
// The path is read as written, with `/` or `\`: a relative path is the
// caller's to resolve first. The answer uses the system's separator.
//
// Node only (`node:fs`): exposed by the `@nodal-agents/shared/real-path`
// subpath, never by the index.

import { realpathSync } from 'node:fs';
import { sep } from 'node:path';

// `/` separators, no trailing one, except on a root: `C:` alone would be the
// drive's current folder and `` nothing at all.
const normalized = (p: string): string => {
  const out = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (out === '') return '/';
  return /^[a-z]:$/i.test(out) ? `${out}/` : out;
};
const native = (p: string): string => (sep === '/' ? p : p.replace(/\//g, sep));

/**
 * The real path of `p`, whether or not it exists: its own when it exists,
 * otherwise its nearest existing ancestor's followed by the rest of `p`. `p`
 * as written when no ancestor can be read.
 */
export function realPathOf(p: string): string {
  const path = normalized(p);
  try {
    return realpathSync.native(path);
  } catch {
    // absent, or an alias of an absent path: one level up.
  }
  const uncRoot = path.startsWith('//') ? path.split('/').slice(0, 4).join('/') : null;
  let current = path;
  const tail: string[] = [];
  for (;;) {
    const idx = current.lastIndexOf('/');
    // No ancestor left to try: the POSIX root, a drive root, or a path with
    // no separator.
    if (idx <= 0 || idx === current.length - 1) return native(path);
    const parent = current.slice(0, idx);
    if (uncRoot !== null && parent.length < uncRoot.length) return native(path);
    tail.unshift(current.slice(idx + 1));
    current = parent;
    const probe = /^[a-z]:$/i.test(current) ? `${current}/` : current;
    let real: string;
    try {
      real = realpathSync.native(probe);
    } catch {
      continue; // this ancestor does not exist either
    }
    return `${real.replace(/[\\/]+$/, '')}${sep}${tail.join(sep)}`;
  }
}
