// program-folder.test.ts — the folders programs cannot be launched from (#1263).

import { describe, expect, it } from 'vitest';
import { programFolderProblem } from '../program-folder';

const SEMICOLON = {
  reason: "Windows does not load a program's libraries from a folder whose path holds a ';'",
  instead: "a folder whose path holds no ';'",
};

describe('programFolderProblem @cap:installer-et-demarrer/moteur', () => {
  it("Windows: a ';' anywhere in the path, a parent included, and only that", () => {
    for (const folder of [
      'C:\\a;b\\bin',
      'C:\\p;q\\plain\\bin',
      'C:\\nodal\\bin;',
      ';C:\\bin',
      'C:/a;b/bin',
    ]) {
      expect(programFolderProblem(folder, 'win32'), folder).toEqual(SEMICOLON);
    }
    for (const folder of [
      'C:\\a,b\\bin',
      'C:\\a b\\bin',
      'C:\\a&b\\bin',
      "C:\\a'b\\bin",
      'C:\\a(b)\\bin',
      'C:\\a^b\\bin',
      'C:\\é\\bin',
    ]) {
      expect(programFolderProblem(folder, 'win32'), folder).toBeNull();
    }
  });

  it("elsewhere a ';' is a character like another", () => {
    for (const platform of ['linux', 'darwin', 'freebsd'] as const) {
      expect(programFolderProblem('/opt/a;b/bin', platform)).toBeNull();
    }
  });
});
