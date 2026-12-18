// setup-process-sandbox.ts — vitest setupFile du runner : dans CETTE suite, le
// bac à sable du processus (`defaultSandbox()`) est un état DÉJÀ RÉGLÉ, celui
// d'un système sans backend (`SANDBOX_NOT_IMPLEMENTED`), sauf dans les fichiers
// dont le bac à sable est le sujet et qui le réactivent
// (`_setProcessSandboxForTests(undefined)`).
//
// Pourquoi (#1243) : chaque tour lit l'état du bac à sable pour construire son
// prompt (`getDeploymentContext`). Sur un Windows 11 avec MXC, le premier état
// d'un processus est une vraie sonde : un conteneur ouvert, des épreuves,
// 3,6 s mesurées dans un processus de test du runner. Des tests qui mesurent
// un tour à la seconde (chat-stop, chat-live, chat-reply-clocks) rougissaient
// avant que ce qu'ils testent ne commence, selon la machine et l'ordre des
// fichiers. Le harnais décide donc UNE fois : la suite du runner tourne comme
// sur Linux, où il n'y a pas de backend.
//
// Ce que la vraie sonde et le vrai conteneur prouvent l'est là où c'est le
// sujet, avec un bac à sable explicite ou réactivé : packages/sandbox,
// packages/tools (sandbox-*), et ici sandbox-three-paths, nodal-port-from-
// sandbox, runtime-block-sandbox-limits-windows, run-command-flow,
// process-scopes, git-sandboxed-runner. Les fichiers de la CI `sandbox-windows`
// passent par la config racine, sans ce fichier.

import { createSandbox, _setProcessSandboxForTests } from '@nodal-agents/sandbox';

_setProcessSandboxForTests(createSandbox(null));
