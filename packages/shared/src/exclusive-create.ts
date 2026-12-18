// exclusive-create.ts — créer un fichier SEULEMENT s'il n'y a rien à ce chemin,
// lien compris, sur tous les systèmes.
//
// POURQUOI PAS `writeFile(path, data, { flag: 'wx' })`. `wx` (O_CREAT | O_EXCL)
// refuse un chemin qui existe déjà, lien symbolique pendant compris, sous
// Linux et macOS : O_EXCL ne suit jamais un lien. Sous Windows, il le SUIT : un
// `.gitignore` planté comme lien vers un fichier absent est ouvert en
// CREATE_NEW sur la cible, qui n'existe pas, donc créée — le serveur hôte écrit
// alors hors du dossier que des commandes confinées contrôlent (mesuré sur le
// runner Windows Server de la CI, project-git.test.ts, 16/10/2026).
//
// LA FORME QUI TIENT PARTOUT. Le contenu est écrit sous un nom que personne ne
// peut deviner (création exclusive, donc rien à suivre), puis rattaché au chemin
// voulu par un lien en dur : `link()` crée une entrée de dossier, ne suit
// jamais la destination, et échoue EEXIST si quoi que ce soit — fichier,
// dossier, lien pendant — s'y trouve déjà. Un seul geste atomique pour
// l'EXISTENCE du chemin : aucune fenêtre entre « tester » et « écrire ».
//
// LE NOM TEMPORAIRE EST DANS UN DOSSIER QUE L'ADVERSAIRE ÉCRIT. Il ne peut pas
// être ailleurs : un lien en dur ne traverse pas les volumes, et le dossier du
// chemin voulu est le seul dont on soit sûr qu'il est sur le même. Entre
// l'écriture et `link()`, une commande confinée pourrait donc remplacer le
// nom temporaire (rename d'un lien, d'un FIFO, d'un autre fichier) : `link()`
// rattacherait alors AUTRE CHOSE que ce qu'on a écrit. On garde donc la poignée
// du fichier écrit, et après `link()` on exige que `path` soit, par son
// identité (volume + inode), CE fichier-là. Sinon l'entrée qu'on vient de créer
// est retirée et l'appel échoue fort. Sous Windows la poignée ouverte empêche en
// plus le remplacement du nom temporaire.
//
// Un système de fichiers sans liens en dur (FAT, certains partages réseau)
// fait échouer l'appel avec l'erreur de `link()` : pas de repli sur une écriture
// qui suivrait un lien (invariant #4).
//
// LA SEULE CRÉATION EXCLUSIVE DU DÉPÔT. Les fichiers d'état (`config.json`,
// `secrets.key`, state-files.ts) passent par ici : ils donnent leur propre
// écriture du nom temporaire (`writeStaged`, privée à son propriétaire avant
// son premier octet) et gardent le reste — le lien, la vérification
// d'identité, le retrait. Synchrone parce que ses appelants le sont (la clé
// maîtresse est créée là où un secret est chiffré, en plein appel synchrone).

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeSync,
} from 'node:fs';

/** Le chemin ne désigne pas le fichier qu'on a écrit : quelqu'un a remplacé le nom temporaire. */
export const EXCLUSIVE_CREATE_SUBSTITUTED = 'EXCLUSIVE_CREATE_SUBSTITUTED';

/**
 * Écrit `data` dans un NOUVEAU fichier à `staged` (création exclusive) et rend
 * sa poignée, OUVERTE : elle est gardée jusqu'après la vérification d'identité.
 */
export type StagedWriter = (staged: string, data: string | Uint8Array) => number;

/** L'écriture par défaut : création exclusive, contenu, poignée rendue ouverte. */
function writePlain(staged: string, data: string | Uint8Array): number {
  const fd = openSync(staged, 'wx');
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* un nom temporaire qu'on ne peut pas retirer ne vaut pas un second échec */
  }
}

/**
 * Crée `path` avec `data` s'il n'y a rien à ce chemin. Lève `EEXIST` sinon (le
 * contenu existant n'est pas touché), ne suit jamais un lien posé à `path`, et
 * ne rend le succès que si `path` est bien le fichier écrit
 * (`EXCLUSIVE_CREATE_SUBSTITUTED` sinon, l'entrée créée retirée).
 */
export function createFileExclusive(
  path: string,
  data: string | Uint8Array,
  writeStaged: StagedWriter = writePlain,
): void {
  // Un nom déjà pris est refusé avant toute écriture : rien n'est mis en
  // attente à côté de lui (le contenu peut être un secret, et sa mise en
  // attente un travail coûteux). Le lien reste la garantie : un nom pris
  // entre ce constat et lui est refusé par lui.
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw Object.assign(new Error(`EEXIST: file already exists, '${path}'`), {
      code: 'EEXIST',
      path,
    });
  }
  const staged = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    const fd = writeStaged(staged, data);
    try {
      linkSync(staged, path);
      const mine = fstatSync(fd, { bigint: true });
      const there = lstatSync(path, { bigint: true });
      if (!there.isFile() || there.dev !== mine.dev || there.ino !== mine.ino) {
        // L'entrée qu'on vient de créer ne désigne pas notre fichier : on la
        // retire (le retrait d'une entrée ne touche jamais sa cible).
        removeQuietly(path);
        throw Object.assign(
          new Error(`${path} is not the file that was written: the staging name was replaced`),
          { code: EXCLUSIVE_CREATE_SUBSTITUTED },
        );
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    removeQuietly(staged);
  }
}

/**
 * Le nom que le verrou partagé (owned-lock.ts) appelle : la même création, la
 * seule. `createFileExclusive` est synchrone dans cette branche, il n'y a donc
 * rien à écrire une seconde fois.
 */
export function createFileExclusiveSync(path: string, data: string | Uint8Array): void {
  createFileExclusive(path, data);
}
