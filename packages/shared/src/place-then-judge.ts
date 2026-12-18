// place-then-judge.ts — une écriture partagée se juge sur ce qui est en place
// APRÈS, pas sur qui a réussi la sienne.
//
// Plusieurs programmes de Nodal posent la même chose au même endroit sans
// verrou commun : deux `up` dans le dossier du paquet (les liens des
// bibliothèques de Postgres, le runtime Visual C++ à côté de postgres.exe), deux
// processus d'une même instance dans le registre des instances. Quand l'un
// réussit, l'écriture de l'autre peut être refusée (EEXIST, EPERM d'un
// renommage sous Windows, fichier de travail retiré) alors que ce qu'il voulait
// est en place. Ce qui compte, c'est l'état obtenu : relu après l'échec, s'il
// est le bon, il n'y a pas d'échec ; s'il ne l'est pas, l'erreur d'origine
// remonte telle quelle.

/** `placed` : ce processus l'a posé ; `found` : son écriture a échoué, mais le bon état est là. */
export type PlacementOutcome = 'placed' | 'found';

/**
 * Lance `place`. S'il lève, relit l'état par `inPlace` : le bon état est là →
 * `found` ; sinon l'erreur de `place` est relancée, inchangée.
 */
export function placeThenJudge(place: () => void, inPlace: () => boolean): PlacementOutcome {
  try {
    place();
    return 'placed';
  } catch (err) {
    if (inPlace()) return 'found';
    throw err;
  }
}
