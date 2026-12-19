// project-git-sandboxed.test.ts — le `git init` du web ne peut rien écrire hors
// du projet, même par un `.git` planté au dernier moment (#628, revue passe 6,
// P1).
//
// La course que la revue a nommée : `initGitRepository` regarde si `.git`
// existe, PUIS lance `git init`. Une commande confinée qui pose `.git` entre les
// deux, en jonction vers un dossier de l'hôte, y faisait écrire le squelette du
// dépôt par le serveur web. La course est jouée ici sans hasard : les
// programmes posent la jonction juste avant de lancer git.
//
// Le TÉMOIN (même jonction, git sur l'hôte) prouve que le piège est armé : le
// squelette arrive bien dans le dossier visé. Par les programmes de Nodal (le
// bac à sable), rien n'y arrive, et `git init` échoue — dit.
//
// Windows, là où le bac à sable des programmes de Nodal est disponible (MXC,
// palier base-container) : sur la machine du propriétaire, et dans le job CI
// `sandbox-windows`.

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  hostPrograms,
  nodalProgramsSandbox,
  withNodalPrograms,
  type ProgramRunner,
  noWorkspaceSandbox,
} from '@nodal-agents/sandbox';
import { initGitRepository } from '../project-git.ts';

const run = promisify(execFile);

const available =
  process.platform === 'win32' && (await nodalProgramsSandbox().status()).state === 'available';

let racine = '';
let projet = '';
let hote = '';

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'nodal-project-git-mxc-'));
  projet = join(racine, 'projet');
  hote = join(racine, 'dossier-de-l-hote');
  await mkdir(projet, { recursive: true });
  await mkdir(hote, { recursive: true });
});

afterEach(async () => {
  await rm(racine, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Ce fichier ouvre le bac à sable des programmes de Nodal là où il est
// disponible, et donc son broker, un processus : il le relâche par la relâche
// du produit (`SandboxBackend.release`), parce qu'un test arrête ce qu'il
// démarre. Sans elle, le broker tient un fichier du profil du fichier, qui ne
// peut plus être retiré (profile-guard.ts). Ce que la relâche n'a pas pu
// arrêter est un échec.
afterAll(async () => {
  const left: unknown[] = [];
  await nodalProgramsSandbox().backend?.release((code, fields) => left.push({ code, fields }));
  expect(left).toEqual([]);
});

/** Les programmes donnés, qui posent la jonction `.git` → `hote` juste avant git. */
function plantingFirst(programs: ProgramRunner): ProgramRunner {
  return {
    async execFile(file, args, opts) {
      await symlink(hote, join(projet, '.git'), 'junction');
      return programs.execFile(file, args, opts);
    },
    spawn: (file, args, opts) => programs.spawn(file, args, opts),
  };
}

describe.runIf(available)(
  'the web’s git init cannot write outside the project, even through a .git planted at the last moment @cap:travailler-sur-des-fichiers/moteur (Windows, MXC available)',
  () => {
    it('par les programmes de Nodal, un dossier neuf reçoit un VRAI dépôt (revue passe 7)', async () => {
      // Sans ce cas, un `git init` confiné qui échoue TOUJOURS (racines mal
      // passées, `chdir` refusé, modèles illisibles) laissait la CI verte, et
      // chaque pose de git en production rendait `failed`.
      const out = await withNodalPrograms((programs) => initGitRepository(projet, programs), {
        workspace: noWorkspaceSandbox,
      });
      expect(out).toEqual({ kind: 'initialised', gitignoreWritten: true });
      const { stdout } = await run('git', ['rev-parse', '--is-inside-work-tree', '--git-dir'], {
        cwd: projet,
        windowsHide: true,
      });
      expect(stdout.trim().split(/\r?\n/)).toEqual(['true', '.git']);
      expect(await readdir(hote)).toEqual([]);
    });

    it('témoin : sur l’hôte, la jonction plantée fait écrire le squelette du dépôt hors du projet', async () => {
      const out = await initGitRepository(projet, plantingFirst(hostPrograms));
      expect(out.kind).toBe('initialised');
      expect(await readdir(hote)).toContain('HEAD');
    });

    it('par les programmes de Nodal : rien n’arrive hors du projet, et l’échec est rendu', async () => {
      const out = await withNodalPrograms(
        (programs) => initGitRepository(projet, plantingFirst(programs)),
        { workspace: noWorkspaceSandbox },
      );
      expect(await readdir(hote), 'git init wrote outside the project').toEqual([]);
      expect(out.kind).toBe('failed');
    });
  },
);
