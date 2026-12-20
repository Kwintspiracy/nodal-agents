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
// it is. After the leading run of separators, kept as written, every run of
// separators is read as one: the rule of both systems (POSIX path resolution
// reads several slashes as one; Windows collapses "a series of slashes that
// follow the first two slashes"), so `a//b` is `a/b` and the climb never
// meets an empty segment. A relative path is the caller's to resolve first.
// The answer uses the system's separator.
//
// What is never probed (real-path-probes.test.ts), ONE rule for the path given
// and for each ancestor of the climb. It counts the path's segments (the
// non-empty names between separators), whatever the separators around them:
//   - no segment (an empty path, separators only, the POSIX root): it names
//     no folder;
//   - on Windows, a path that starts with `//` is probed down to its second
//     segment, never below (`//server/share`), and the device form of a share
//     (`//?/UNC/server/share`, `//./UNC/...`, `UNC` in any case) down to its
//     fourth: climbing from a share must never land anywhere but in that
//     share. `//server` alone is, depending on the way the string reaches the
//     system, a server without a share or a folder of the current drive, and
//     in neither case what the path names. Any other device path (`//?/C:`,
//     `//./pipe`) is probed down to its second segment.
// A drive alone, in any form (`C:`, `//?/C:`, `//./C:`), is probed as its root
// `C:/`: `C:` alone is the drive's current folder, and the device form of a
// drive is its volume, which `realpath` does not resolve.
// A path the rule does not probe is given back as written, with the system's
// separators and its runs of separators reduced: two spellings of one such
// path have one answer, and an empty path stays empty, never a root it did
// not name. On
// POSIX a path that starts with `//` is no share: it climbs like any other.
//
// Node only (`node:fs`): exposed by the `@nodal-agents/shared/real-path`
// subpath, never by the index.

import { realpathSync } from 'node:fs';

/**
 * The path with `/` as its only separator (Windows: `\` read as one), its
 * leading run of separators as written and every other run reduced to one, no
 * trailing one, except on a path of separators only, kept as written, and on a
 * drive: `C:` alone would be the drive's current folder.
 */
function normalized(p: string, windows: boolean): string {
  const slashed = windows ? p.replace(/\\/g, '/') : p;
  if (/^\/+$/.test(slashed)) return slashed;
  const lead = /^\/*/.exec(slashed)?.[0] ?? '';
  const reduced = lead + slashed.slice(lead.length).replace(/\/+/g, '/');
  const out = reduced.replace(/\/+$/, '');
  return windows && /^[a-z]:$/i.test(out) ? `${out}/` : out;
}

/** What is probed for `path`: itself, or a drive alone as its root (header). */
function probeOf(path: string, windows: boolean): string {
  const drive = windows ? /^(?:\/\/[?.]\/)?([a-z]:)\/?$/i.exec(path) : null;
  return drive ? `${drive[1]}/` : path;
}

/** The rule of what is never probed: see the header. */
function probed(path: string, windows: boolean): boolean {
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0) return false;
  if (!windows || !path.startsWith('//')) return true;
  const device = segments[0] === '?' || segments[0] === '.';
  if (!device) return segments.length >= 2;
  return segments[1]?.toUpperCase() === 'UNC' ? segments.length >= 4 : segments.length >= 2;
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
  if (!probed(path, windows)) return native(path);
  try {
    return realpathSync.native(probeOf(path, windows));
  } catch {
    // absent, or an alias of an absent path: one level up.
  }
  let current = path;
  const tail: string[] = [];
  for (;;) {
    const idx = current.lastIndexOf('/');
    // No ancestor left to try: a root (POSIX, drive), or a path with no separator.
    if (idx <= 0 || idx === current.length - 1) return native(path);
    const parent = current.slice(0, idx);
    if (!probed(parent, windows)) return native(path);
    tail.unshift(current.slice(idx + 1));
    current = parent;
    const probe = probeOf(current, windows);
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
