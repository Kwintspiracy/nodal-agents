// file-ops/guarded-fs.ts — the ONLY writes to disk of the tools package.
//
// Every file tool that creates, replaces, moves, renames, links or removes a
// path writes through these functions, and each of them runs the .git guard
// (`guardWritePath`, `guardRemovedPath`, workspace.ts) on every path it
// writes, right before the system call. A tool cannot write in a `.git`
// without going through here: `architecture.test.ts` refuses any import of a
// writing function of `node:fs` elsewhere in the package
// (`scanForFsWritesOutsideGuard`, @nodal-agents/test-kit), and any `open`
// with a writing flag.
//
// The tools also resolve their targets with `resolveWritePath`, which applies
// the same guard: the refusal then comes before an approval card or an
// intention. This module is what makes it hold for every write, including
// the temporary files, reservations and links a tool makes along the way.
//
// Same names and signatures as `node:fs/promises`, for the forms the package
// uses.

import {
  copyFile as fsCopyFile,
  link as fsLink,
  mkdir as fsMkdir,
  open as fsOpen,
  rename as fsRename,
  rmdir as fsRmdir,
  unlink as fsUnlink,
  utimes as fsUtimes,
  writeFile as fsWriteFile,
  type FileHandle,
} from 'node:fs/promises';
import type { MakeDirectoryOptions } from 'node:fs';
import { guardRemovedPath, guardWritePath } from './workspace';

/** Writes `data` to `path` (created or replaced in place). */
export async function writeFile(
  path: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding,
): Promise<void> {
  await guardWritePath(path);
  await fsWriteFile(path, data, encoding);
}

/**
 * Renames `from` to `to`: both are written, and `from` is removed from where
 * it was. A `from` that is a folder holding a `.git` is refused
 * (`guardRemovedPath`): this is the one primitive that can carry a
 * repository away.
 */
export async function rename(from: string, to: string): Promise<void> {
  await guardRemovedPath(from);
  await guardWritePath(to);
  await fsRename(from, to);
}

/** Removes the file `path` (a directory is never removed by `unlink`). */
export async function unlink(path: string): Promise<void> {
  await guardWritePath(path);
  await fsUnlink(path);
}

/** Removes the EMPTY directory `path`: an empty one holds no `.git`. */
export async function rmdir(path: string): Promise<void> {
  await guardWritePath(path);
  await fsRmdir(path);
}

/** Creates the directory `path` (and its parents with `recursive`). */
export async function mkdir(
  path: string,
  options?: MakeDirectoryOptions,
): Promise<string | undefined> {
  await guardWritePath(path);
  return fsMkdir(path, options);
}

/** Copies `source` (read) to `destination` (written). */
export async function copyFile(source: string, destination: string): Promise<void> {
  await guardWritePath(destination);
  await fsCopyFile(source, destination);
}

/**
 * Gives the file `existing` a second name `newPath`. Both are judged: a
 * second name of a file in `.git` would let a later write reach it.
 */
export async function link(existing: string, newPath: string): Promise<void> {
  await guardWritePath(existing);
  await guardWritePath(newPath);
  await fsLink(existing, newPath);
}

/** Sets the access and modification times of `path`. */
export async function utimes(path: string, atime: Date, mtime: Date): Promise<void> {
  await guardWritePath(path);
  await fsUtimes(path, atime, mtime);
}

/** Creates `path` for writing, failing with EEXIST when the name is taken (O_EXCL). */
export async function openExclusive(path: string): Promise<FileHandle> {
  await guardWritePath(path);
  return fsOpen(path, 'wx');
}
