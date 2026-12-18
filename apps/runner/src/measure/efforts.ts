// measure/efforts.ts — les paliers de raisonnement qu'une mesure peut jouer.
//
// Un module À PART, léger : la ligne de commande doit pouvoir REFUSER un
// `--efforts` illisible avant de charger le moteur de tour du runner (plusieurs
// secondes), comme elle refuse déjà une fiche absente. `spoken-reasoning.ts`
// les ré-exporte, les appelants existants ne changent pas.

import { REASONING_EFFORT_LEVELS, type ReasoningEffort } from '@nodal-agents/shared';

/** Un effort mesuré : un palier de l'échelle, ou `auto` (NULL rangé). */
export type MeasuredEffort = ReasoningEffort | 'auto';

export function parseMeasuredEffort(value: string): MeasuredEffort {
  if (value === 'auto') return 'auto';
  if ((REASONING_EFFORT_LEVELS as readonly string[]).includes(value)) {
    return value as ReasoningEffort;
  }
  throw new Error(
    `unknown effort "${value}" (expected auto or one of ${REASONING_EFFORT_LEVELS.join(', ')})`,
  );
}
