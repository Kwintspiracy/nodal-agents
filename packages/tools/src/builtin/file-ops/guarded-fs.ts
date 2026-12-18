// file-ops/guarded-fs.ts — the ONLY disk writes of the tools package.
//
// Every file tool that creates, replaces, moves, renames, links or removes a
// path writes through these functions, and each of them runs the guard
// (`guardWritePath`, `guardRemovedPath`, workspace.ts) on every path it
// writes, right before the system call, within the scope the write was
// resolved in (`WriteScope`, built by `writeScopeOf` only: the workspace
// roots, or the skill folder; a path that lands outside it is refused). A tool
// cannot write in git's data without going through here:
// `architecture.test.ts` refuses, anywhere else in the package, any import of
// a writing function of `node:fs` and of `open` (a descriptor can be opened
// for writing whatever the flag looks like). A reader that needs a descriptor
// takes it from `openForReading` below.
//
// Each write also asks the write gate (`write-gate.ts`): run by `executeTool`,
// a tool that does not declare its write targets to the seam is stopped here.
//
// The tools also resolve their targets with `resolveWritePath`, which applies
// the same guard: the refusal then comes before an approval card or an
// intention. This module is what makes it hold for every write, including
// the temporary files, reservations and links a tool makes along the way.
//
// Same names and signatures as `node:fs/promises`, for the forms the package
// uses, with the scope first: no write without one.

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
import { resolve } from 'node:path';
import { guardRemovedPath, guardWritePath, WorkspaceError, type WriteScope } from './workspace';
import { assertWriteDeclared } from '../../write-gate';

/**
 * Refuses a path that is not already absolute and normalized (`resolve(p)`
 * differs: relative, a `.` or `..` segment, a doubled or trailing separator,
 * `/` under Windows). The guard judges the normalized form; the system writes
 * the path as given, and under POSIX resolves `..` after the links before it
 * (`link/../x`). Both must be the same path: it is refused, never normalized
 * here. Checked before any system call.
 */
function assertNormalized(...paths: string[]): void {
  for (const path of paths) {
    const normalized = resolve(path);
    if (normalized !== path) {
      throw new WorkspaceError(
        'write_path_not_normalized',
        `Refused: "${path}" is not an absolute, normalized path (it would be read as ` +
          `"${normalized}"). A guarded write takes the exact path it writes.`,
      );
    }
  }
}

/** The path shape, the gate, then the guard on every path the write changes. */
async function judge(scope: WriteScope, ...paths: string[]): Promise<void> {
  assertNormalized(...paths);
  assertWriteDeclared();
  for (const path of paths) await guardWritePath(scope, path);
}

/** Writes `data` to `path` (created or replaced in place). */
export async function writeFile(
  scope: WriteScope,
  path: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding,
): Promise<void> {
  await judge(scope, path);
  await fsWriteFile(path, data, encoding);
}

/**
 * Renames `from` to `to`: both are written, and `from` is removed from where
 * it was. A `from` that is a folder holding git's data is refused
 * (`guardRemovedPath`): this is the one primitive that can carry a
 * repository away.
 */
export async function rename(scope: WriteScope, from: string, to: string): Promise<void> {
  assertNormalized(from);
  await judge(scope, to);
  await guardRemovedPath(scope, from);
  await fsRename(from, to);
}

/** Removes the file `path` (a directory is never removed by `unlink`). */
export async function unlink(scope: WriteScope, path: string): Promise<void> {
  await judge(scope, path);
  await fsUnlink(path);
}

/** Removes the EMPTY directory `path`: an empty one holds no git data. */
export async function rmdir(scope: WriteScope, path: string): Promise<void> {
  await judge(scope, path);
  await fsRmdir(path);
}

/** Creates the directory `path` (and its parents with `recursive`). */
export async function mkdir(
  scope: WriteScope,
  path: string,
  options?: MakeDirectoryOptions,
): Promise<string | undefined> {
  await judge(scope, path);
  return fsMkdir(path, options);
}

/** Copies `source` (read) to `destination` (written). */
export async function copyFile(
  scope: WriteScope,
  source: string,
  destination: string,
): Promise<void> {
  await judge(scope, destination);
  await fsCopyFile(source, destination);
}

/**
 * Gives the file `existing` a second name `newPath`. Both are judged: a
 * second name of a file in git's data would let a later write reach it.
 */
export async function link(scope: WriteScope, existing: string, newPath: string): Promise<void> {
  await judge(scope, existing, newPath);
  await fsLink(existing, newPath);
}

/** Sets the access and modification times of `path`. */
export async function utimes(
  scope: WriteScope,
  path: string,
  atime: Date,
  mtime: Date,
): Promise<void> {
  await judge(scope, path);
  await fsUtimes(path, atime, mtime);
}

/** Creates `path` for writing, failing with EEXIST when the name is taken (O_EXCL). */
export async function openExclusive(scope: WriteScope, path: string): Promise<FileHandle> {
  await judge(scope, path);
  return fsOpen(path, 'wx');
}

/**
 * Opens `path` READ-ONLY: the one way for the package's readers to hold a
 * descriptor, since `open` itself is reserved to this module. Nothing is
 * written, so nothing is judged; a write through this handle fails at the
 * system.
 */
export async function openForReading(path: string): Promise<FileHandle> {
  return fsOpen(path, 'r');
}
