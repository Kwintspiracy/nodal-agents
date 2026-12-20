// program-folder.ts — can a program be launched from this folder? (#1263)
//
// One question, asked wherever Nodal decides the folder it launches programs
// from: today the binaries of the embedded database (`refuseBinaryFolder`,
// apps/cli/src/lib/postgres-launch.ts). The page renderer, kept under Nodal's
// folder, is the other such place; it is not asked yet (its own measurement
// first).
//
// On Windows, a `;` anywhere in the folder's path, a parent included: pg_ctl,
// initdb and postgres all exit 0xC0000135 (STATUS_DLL_NOT_FOUND) on `-V`, the
// libraries beside the program are no longer found (runs 50450592073 and
// 50451610979). A `,` loads. A DATA folder holding `;` is fine: this is about
// where the programs are, not where they write.
//
// initdb still created a database from such a folder, only because it is
// started with that folder as its current directory, and the current directory
// is one of the places Windows looks for libraries. That route is not relied
// on, for two reasons:
//   (a) it is a legacy step of the search that a machine can remove
//       (CWDIllegalInDllSearch, SetDefaultDllDirectories): the very route that
//       hardened machines close against planted libraries;
//   (b) Postgres on Windows starts each server process anew from the
//       postmaster, whose current directory is the data folder: those
//       processes would not find their libraries, and their directory is not
//       ours to choose.

export interface ProgramFolderProblem {
  /** Why no program can be launched from the folder. */
  readonly reason: string;
  /** What a folder that works looks like. */
  readonly instead: string;
}

/** Null when programs can be launched from `folder` on `platform`. */
export function programFolderProblem(
  folder: string,
  platform: NodeJS.Platform = process.platform,
): ProgramFolderProblem | null {
  if (platform === 'win32' && folder.includes(';')) {
    return {
      reason: "Windows does not load a program's libraries from a folder whose path holds a ';'",
      instead: "a folder whose path holds no ';'",
    };
  }
  return null;
}
