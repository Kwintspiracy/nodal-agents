// profile-guard.ts — no test reaches the profile of the person running it.
//
// POURQUOI (19/12/2026). Le code du produit ouvre le dossier de Nodal par la
// porte de #1217 : il le lit, et peut changer les droits de ce qu'il contient
// (les fichiers secrets, les dossiers de Nodal). Ce dossier se lit dans
// `NODALAI_HOME`, et, quand elle n'est pas posée, c'est `~/.nodalai`, celui de
// la personne. Deux tests qui ne la posaient pas ont ainsi changé, sur une
// machine de développement, les droits de `config.json`, `secrets.key` et de
// six dossiers de la vraie installation (#1295, pendant son écriture). Et le
// dossier de Nodal n'est pas le seul état que le code calcule depuis le
// profil : le registre des installations (`~/.nodalai-instances`), les
// campagnes et clés du banc, le service du CLI, le fichier de Claude Desktop
// (sous `APPDATA`, sous Windows), `~/.codex`.
//
// LA RÈGLE. Chaque fichier de test tourne dans SON profil, neuf, dans le
// dossier de son run (test-run-dir.ts), lui-même dans le dossier temporaire : `USERPROFILE` et `HOME` le désignent (c'est là que
// `os.homedir()` lit), `APPDATA` sous Windows y pointe aussi, et `NODALAI_HOME`
// y désigne `.nodalai`, quoi que dise le shell qui a lancé vitest (celui d'un
// développeur qui fait tourner une seconde instance la pose sur cette
// instance). Son dossier temporaire y est aussi (`TEMP`, `TMP`, `TMPDIR` :
// c'est là que `os.tmpdir()` lit) : ce que le fichier crée « dans le dossier
// temporaire » est dans son profil. Le profil est retiré après le fichier, et
// avec lui tout ce que le fichier a écrit : rien ne lui survit. Celui d'un
// worker tué avant d'avoir fini part avec le dossier du run, à la fin du run. Ce que tous les
// fichiers d'un passage partagent (verrous et registres de Postgres, ports
// réservés) vit dans le dossier temporaire du passage (shared-tmpdir.ts).
// La base commune de vitest
// (vitest.base.ts) le met en place pour chaque paquet ; un test qui porte sur
// le dossier PAR DÉFAUT le dit : `vi.stubEnv('NODALAI_HOME', undefined)`, et
// ce dossier par défaut est alors celui du profil factice.
//
// LA SEULE LECTURE DU VRAI PROFIL : les ports de l'installation, lus par la
// base dans le processus principal avant tout test, et passés en numéros
// (installed-ports.ts).
//
// CE QUI N'EST PAS COUVERT : `LOCALAPPDATA` reste celui de la personne (les
// caches de npm, de Playwright et de pnpm y vivent, et des enfants comme `npx`
// en ont besoin) ; un processus enfant lancé avec un environnement reconstruit
// sans ces variables ; les parcours Playwright, qui visent une stack déjà
// démarrée ; le processus principal de vitest et ses `globalSetup`, qui
// tournent avant le premier fichier.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { sharedTmpdir } from './shared-tmpdir';
import { TEST_RUN_PREFIX, testRunDir } from './test-run-dir';

// DES NOMS COURTS. Le profil vit dans le dossier du run, qui seul se
// reconnaît au premier niveau du dossier temporaire : le profil n'a plus à
// dire ce qu'il est. Un nom court pour lui et pour son dossier temporaire tient
// le chemin d'un test à quelques caractères de plus que sans la garde (34 au
// lieu de 56), sous la limite de 260 de Windows quand le dossier temporaire
// est déjà long (un faux profil profond, un compte au nom long).

/** Le début du nom de chaque profil de test, suivi des six caractères de mkdtemp. */
export const TEST_PROFILE_PREFIX = 'p';

/** Le nom d'un profil de test. */
export const TEST_PROFILE_NAME = new RegExp(`^${TEST_PROFILE_PREFIX}[A-Za-z0-9]{6}$`);

/** Le nom du dossier temporaire d'un profil. */
export const TEST_PROFILE_TMP = 't';

/**
 * `dir` est un profil de test : un nom de profil, dans un dossier de run. La
 * seule définition ; aucun lecteur ne réécrit le nom.
 */
export function isTestProfile(dir: string): boolean {
  return (
    TEST_PROFILE_NAME.test(basename(dir)) && basename(dirname(dir)).startsWith(TEST_RUN_PREFIX)
  );
}

export interface IsolatedProfile {
  /** Le profil, posé dans `USERPROFILE` et `HOME`. */
  readonly dir: string;
  /** Son dossier de Nodal, `<profil>/.nodalai`, posé dans `NODALAI_HOME`. */
  readonly nodalHome: string;
  /** Son dossier temporaire, `<profil>/t`, posé dans `TEMP`, `TMP` et `TMPDIR`. */
  readonly tmp: string;
  /**
   * Le retire. Un profil qu'on ne peut pas retirer est un ÉCHEC du fichier
   * (TEST_PROFILE_NOT_REMOVED) : c'est presque toujours un processus que le
   * fichier a lancé et n'a pas arrêté, qui tient un fichier du profil. Un test
   * arrête ce qu'il démarre ; un avertissement laisserait passer le suivant.
   */
  remove(): void;
}

type Remove = (dir: string) => void;

// MEASURE ONLY (branch measure/test-profile-guard, never merged). With
// NODAL_MEASURE_PROFILE=1, each removal says how long it took and whether the
// broker's Node was in the profile, and, under Linux, which processes still
// name the profile (command line or working directory) at that moment: there
// a removal succeeds under a live process, and nothing else would say so.
const MEASURING_RUN = process.env['NODAL_MEASURE_PROFILE'] === '1';

function aliveIn(dir: string): string[] {
  if (process.platform !== 'linux') return [];
  const found: string[] = [];
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    if (Number(pid) === process.pid) continue;
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
      let cwd = '';
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        cwd = '';
      }
      if (cmd.includes(dir) || cwd.startsWith(dir))
        found.push(`pid=${pid} cwd=${cwd} cmd=${cmd.slice(0, 200)}`);
    } catch {
      continue;
    }
  }
  return found;
}

const removeTree: Remove = (dir) =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

const TEMP_VARIABLES = ['TEMP', 'TMP', 'TMPDIR'] as const;

/** Un profil neuf, dans le dossier du run (TEST_RUN_DIR_UNSET sans lui), posé dans `env`. */
export function isolateProfile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  removeDir: Remove = removeTree,
): IsolatedProfile {
  const shared = sharedTmpdir(env);
  const dir = mkdtempSync(join(testRunDir(env), TEST_PROFILE_PREFIX));
  const nodalHome = join(dir, '.nodalai');
  mkdirSync(nodalHome);
  const tmp = join(dir, TEST_PROFILE_TMP);
  mkdirSync(tmp);
  for (const v of TEMP_VARIABLES) env[v] = tmp;
  env['USERPROFILE'] = dir;
  env['HOME'] = dir;
  if (platform === 'win32') env['APPDATA'] = join(dir, 'AppData', 'Roaming');
  env['NODALAI_HOME'] = nodalHome;
  return {
    dir,
    nodalHome,
    tmp,
    remove: () => {
      // Le dossier temporaire redevient celui du passage avant le retrait : ce
      // qui tourne encore dans ce processus n'écrit pas dans un dossier retiré.
      for (const v of TEMP_VARIABLES) env[v] = shared;
      const MEASURING = MEASURING_RUN && env === process.env;
      const broker =
        existsSync(join(dir, 'test-sandbox', 'broker-node')) ||
        existsSync(join(dir, '.nodalai', 'sandbox', 'broker-node'));
      if (MEASURING)
        for (const a of aliveIn(dir)) process.stderr.write(`MEASURE-PROFILE alive ${a}\n`);
      const started = Date.now();
      try {
        removeDir(dir);
        if (MEASURING)
          process.stderr.write(
            `MEASURE-PROFILE removal ms=${Date.now() - started} broker=${broker}\n`,
          );
      } catch (err) {
        throw new Error(
          `TEST_PROFILE_NOT_REMOVED: the test profile ${dir} could not be removed (${String(err)}). ` +
            'Something this test file started still holds a file in it: a test stops what it starts.',
          { cause: err },
        );
      }
    },
  };
}

// QUI RETIRE LE PROFIL. Pas un `afterAll` : vitest n'appelle aucun crochet d'un
// fichier dont tous les cas sont sautés, ni d'un fichier dont l'import lève, et
// leur profil restait (mesure du 20/12 : un profil laissé par fichier sauté).
// Le profil est TENU dès sa création (setup-test-profile.ts), et le lanceur de
// cas de la base (profile-runner.ts) retire ce qui est tenu quand le processus
// a fini ses fichiers, quoi qu'il leur soit arrivé. Les crochets `afterAll`
// (l'arrêt du bac à sable) passent avant.
//
// Le registre vit sur `globalThis` : le fichier de setup et le lanceur peuvent
// charger ce module chacun de leur côté, et le registre doit être le même.
const HELD_PROFILES = Symbol.for('nodal-agents.test-kit.held-profiles');

function heldProfiles(): IsolatedProfile[] {
  const g = globalThis as unknown as Record<symbol, IsolatedProfile[] | undefined>;
  return (g[HELD_PROFILES] ??= []);
}

/** Tient `profile` jusqu'à `removeHeldProfiles`. */
export function holdProfile(profile: IsolatedProfile): IsolatedProfile {
  heldProfiles().push(profile);
  return profile;
}

/**
 * Retire chaque profil tenu, et les oublie. Lève TEST_PROFILE_NOT_REMOVED
 * quand un retrait échoue, après avoir tenté tous les autres.
 */
export function removeHeldProfiles(): void {
  const failures: Error[] = [];
  for (const profile of heldProfiles().splice(0)) {
    try {
      profile.remove();
    } catch (err) {
      failures.push(err as Error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map((f) => f.message).join('\n'));
  }
}
