// real-mxc.ts — LA décision « sauter ou échouer » des preuves sur le vrai MXC
// de ce paquet, en un seul endroit (#1249, passe 7 ; même forme que #1260).
//
// Un job DÉCLARE jouer le vrai MXC en posant `NODAL_REAL_MXC_REQUIRED=1`
// (`sandbox-windows`, ci.yml). Dans un tel job, une condition de machine qui
// manque est un ÉCHEC qui la nomme, jamais un saut : une preuve ne disparaît
// pas d'un job vert sans que personne le voie. Ailleurs (un poste de
// développeur, un autre palier), elle se saute, et le dit.
//
// Rien ici ne charge le SDK : ce module se prouve sur toute machine.

/** La variable qu'un job pose pour déclarer qu'il joue les preuves sur le vrai MXC. */
export const REAL_MXC_REQUIRED_ENV = 'NODAL_REAL_MXC_REQUIRED';

const declared = (): boolean => process.env[REAL_MXC_REQUIRED_ENV] === '1';

const failure = (missing: string): Error =>
  new Error(
    `REAL_MXC_PRECONDITION_MISSING: this job declares the real MXC (${REAL_MXC_REQUIRED_ENV}=1), and ${missing}`,
  );

/**
 * Une condition `missing` manque, DANS un test du vrai MXC : sauté et dit (le
 * rapporteur par défaut ne dit pas la raison d'un saut), ou, dans un job qui
 * déclare le vrai MXC, un échec qui la nomme.
 */
export function realMxcPreconditionMissing(
  ctx: { skip: (note?: string) => void },
  missing: string,
): void {
  if (declared()) throw failure(missing);
  console.warn(`SKIPPED (real MXC): ${missing}`);
  ctx.skip(missing);
}

/**
 * La machine elle-même (`here` : Windows au palier base-container) : sans
 * elle, les suites du vrai MXC se sautent par leur nom (`runIf`), sauf dans un
 * job qui les déclare, où ceci LÈVE.
 */
export function realMxcHereOrFail(here: boolean, missing: string): void {
  if (!here && declared()) throw failure(missing);
}
