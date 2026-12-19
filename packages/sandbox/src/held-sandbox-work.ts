// held-sandbox-work.ts — ce que CE processus tient par le bac à sable, pour que
// la fin d'un fichier de test l'arrête comme l'arrêt du runner.
//
// Deux choses tiennent des processus au-delà de l'appel qui les a lancés :
//   - un backend MXC tient un courtier, lancé depuis le Node du courtier rangé
//     dans le dossier du bac à sable (broker-node.ts) ;
//   - un périmètre de job tient l'hôte de ses commandes (job-host.ts), lancé
//     depuis un script du même dossier, et ce que ses commandes ont démarré.
// En production, le runner ferme tous les périmètres à son arrêt
// (`closeAllJobProcessScopes`), et ses courtiers meurent avec lui. Un fichier
// de test, lui, se termine dans un processus qui continue (le worker de
// vitest) : ce qu'il n'arrête pas survit au fichier et tient un fichier de son
// profil, qui ne peut alors plus être retiré
// (packages/test-kit/src/profile-guard.ts).
//
// UN endroit, et pas un arrêt par fichier : un fichier ouvre son bac à sable de
// bien des façons (celui du processus, celui des programmes de Nodal, une
// batterie à lui, une sonde par cas, un job lancé de bout en bout), et une
// liste tenue à la main en oublierait. Chacun s'inscrit ici, et la fin du
// fichier fait ce que fait le produit : les périmètres fermés d'abord, puis les
// backends relâchés par leur propre relâche (`SandboxBackend.release`). Ce
// module ne charge rien d'autre, pour que la base de vitest puisse le donner à
// tous les paquets.

import type { SandboxLog } from './types';

type Release = (log: SandboxLog) => Promise<void>;

const backends = new Set<Release>();
const scopeClosers = new Set<() => Promise<void>>();

/** Inscrit la relâche d'un backend que ce processus vient d'ouvrir. */
export function holdBackend(release: Release): void {
  backends.add(release);
}

/** Inscrit la fermeture de tous les périmètres de ce processus (job-scope.ts). */
export function holdScopes(closeAll: () => Promise<void>): void {
  scopeClosers.add(closeAll);
}

/**
 * Tests seulement : arrête ce que ce processus tient par le bac à sable, comme
 * l'arrêt du runner : tous les périmètres fermés, puis tous les backends
 * ouverts depuis le dernier appel relâchés. Ce qu'une relâche n'a pas pu
 * arrêter (`SANDBOX_RELEASE_FAILED`, ou tout ce qu'elle dit) LÈVE
 * `SANDBOX_NOT_RELEASED`, en le citant : le fichier de test échoue.
 */
export async function _stopSandboxWorkForTests(): Promise<void> {
  await Promise.all([...scopeClosers].map((closeAll) => closeAll()));
  const all = [...backends];
  backends.clear();
  const said: string[] = [];
  const log: SandboxLog = (code, fields) => said.push(`${code} ${JSON.stringify(fields)}`);
  await Promise.all(all.map((release) => release(log)));
  if (said.length > 0) {
    throw new Error(
      `SANDBOX_NOT_RELEASED: sandbox work outlived the test file that started it: ${said.join('; ')}`,
    );
  }
}
