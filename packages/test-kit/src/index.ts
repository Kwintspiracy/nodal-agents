// @nodal-agents/test-kit — le socle de test réutilisable de Nodal-Agents.
//
// Trois harnais, chacun issu d'un manque que l'audit du 07/08/2026 a exposé :
//
//   builders        — fini les 40 lignes de RunnerEnv recopiées d'un test à
//                     l'autre. Une seule définition de « normal », et le test ne
//                     dit plus que ce qui en diffère.
//   gate            — le branchement le plus conséquent du produit (un outil
//                     s'exécute-t-il sans humain ?) devient une ligne, et
//                     « dans les quatre modes d'autonomie » devient l'option la
//                     moins chère à écrire plutôt que celle qu'on saute.
//   trust-boundary  — INJECT-001 se prouvait par grep. Un grep n'est pas un
//                     test : une frontière ajoutée demain arrive désormais avec
//                     la question déjà posée.
//   architecture    — les scanners d'invariants, une fois, au lieu de quinze
//                     copies qui peuvent diverger.
//   real-postgres   — un VRAI Postgres à deux connexions pour les tests de
//                     course ; PGlite sérialise tout et ne prouve aucun verrou.
//   cluster-lock    — un seul démarrage de cluster à la fois sur la MACHINE :
//                     turbo lance un vitest par paquet, et aucun réglage vitest
//                     ne voit au-delà du sien (issue #130).
//   cluster-registry— un cluster de test meurt avec son lanceur, Ctrl+C compris.
//   shared-postgres — un serveur par run, une base par fichier `.pg` (#471) ;
//                     son `globalSetup` est `pg-global-setup.ts`.
//   complete-lines  — les lignes COMPLÈTES d'un fichier qu'un autre processus
//                     écrit encore : jamais une ligne à moitié écrite (#1278).
//   counter-process — un démon de test qui prouve qu'il vit en comptant, et
//                     l'attente BORNÉE de sa hausse, qui dit pourquoi elle
//                     n'est pas venue (#834) ; et `readWritten`, LA lecture
//                     d'une valeur qu'un autre processus écrit (un entier :
//                     `readCounter` ; un objet JSON : `readJsonObject`) (#1278).
//   process-watch   — la mort d'un processus de test lue sur le processus
//                     TENU, jamais sur un pid que Windows a pu redonner (#834).
//                     Elle refuse ce qui n'est pas un pid du système, et ne lit
//                     « mort » que ce que le système dit mort (#1278).
//   process-table   — les processus qui portent un fragment (le profil d'un
//                     arbre), et l'attente bornée qu'il n'y en ait plus : une
//                     table qui ne répond pas n'est jamais lue vide (#1267).
//   until-answered  — une question au vrai système reposée tant que le produit
//                     répond « pas de réponse à temps », dans le budget du cas ;
//                     toute autre réponse rendue aussitôt (#1330).
//   mxc-tier        — un palier MXC que la sonde du SDK n'a pas pu lire fait
//                     échouer la suite, il ne la saute pas.
//
// Ce paquet est privé et ne part jamais dans le tarball : il n'est référencé que
// par des devDependencies.

export * from './types';
export * from './builders';
export * from './gate';
export * from './trust-boundary';
export * from './architecture';
// What is SOURCE in the repository, for every scanner: git's own view.
export * from './source-files';
export * from './real-postgres';
export * from './installed-ports';
export * from './shared-tmpdir';
export * from './test-run-dir';
export * from './test-ports';
export * from './cluster-lock';
export * from './cluster-registry';
export * from './shared-postgres';
export * from './complete-lines';
export * from './counter-process';
export * from './process-watch';
// The processes carrying a fragment, and the bounded wait for there being none (#1267).
export * from './process-table';
// A question to the real system asked again until answered, in the case's budget (#1330).
export * from './until-answered';
export * from './mxc-tier';
export * from './windows-env';
export * from './stated-limits';
// A real small PDF (a text page, a scanned page) built in the test (#903).
export * from './pdf';
// N disk operations with a bounded number in flight, not N at once (#1034).
export * from './bounded-io';
// A wait for a file that says so when the file does not come, never a silent return (#1042).
export * from './wait-for-file';
// A fake `@microsoft/mxc-sdk` the real broker resolves: what MXC receives, and a
// machine whose container filter does not hold or has no route (#1243).
export * from './fake-mxc-sdk';
