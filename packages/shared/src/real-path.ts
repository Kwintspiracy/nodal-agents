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
// Separators are the system's: `/` and `\` on Windows, `/` alone elsewhere. On
// POSIX a backslash is a character of a folder's name: `/srv/a\b` is one folder,
// `/srv/a/b` another, and an existing folder whose name holds one is found as
// it is. A relative path is the caller's to resolve first. The answer uses the
// system's separator.
//
// What is probed (real-path-probes.test.ts): never the POSIX root, and on
// Windows never `//server` alone (a synchronous network resolution that can
// wait on a server that is gone, and the caller's thread with it: the climb
// stops at the share) nor `C:` alone (the drive's current folder, not its
// root: `C:/` instead). On POSIX a path that starts with `//` is no share:
// it climbs like any other, and stops before the root as any other does.
//
// Node only (`node:fs`): exposed by the `@nodal-agents/shared/real-path`
// subpath, never by the index.

import { realpathSync } from 'node:fs';

/**
 * The path with `/` as its only separator (Windows: `\` read as one), no
 * trailing one, except on a root: `C:` alone would be the drive's current
 * folder, and an empty path nothing at all.
 */
function normalized(p: string, windows: boolean): string {
  const out = (windows ? p.replace(/\\/g, '/') : p).replace(/\/+$/, '');
  if (out === '') return '/';
  return windows && /^[a-z]:$/i.test(out) ? `${out}/` : out;
}

/**
 * The real path of `p`, whether or not it exists: its own when it exists,
 * otherwise its nearest existing ancestor's followed by the rest of `p`. `p`
 * as written when no ancestor can be read.
 *
 * `platform` is the system whose separators `p` is read with; the disk read is
 * this process's (a test of another system's paths replaces it).
 */
export function realPathOf(p: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32';
  const sep = windows ? '\\' : '/';
  const native = (x: string): string => (windows ? x.replace(/\//g, sep) : x);
  const path = normalized(p, windows);
  try {
    return realpathSync.native(path);
  } catch {
    // absent, or an alias of an absent path: one level up.
  }
  const uncRoot = windows && path.startsWith('//') ? path.split('/').slice(0, 4).join('/') : null;
  let current = path;
  const tail: string[] = [];
  for (;;) {
    const idx = current.lastIndexOf('/');
    // No ancestor left to try: a root (POSIX, drive), or a path with no separator.
    if (idx <= 0 || idx === current.length - 1) return native(path);
    const parent = current.slice(0, idx);
    // Only separators left (`//x` on POSIX): the root, never probed.
    if (/^\/+$/.test(parent)) return native(path);
    if (uncRoot !== null && parent.length < uncRoot.length) return native(path);
    tail.unshift(current.slice(idx + 1));
    current = parent;
    const probe = windows && /^[a-z]:$/i.test(current) ? `${current}/` : current;
    let real: string;
    try {
      real = realpathSync.native(probe);
    } catch {
      continue; // this ancestor does not exist either
    }
    const trimmed = real.replace(windows ? /[\\/]+$/ : /\/+$/, '');
    return `${trimmed}${sep}${tail.join(sep)}`;
  }
}
