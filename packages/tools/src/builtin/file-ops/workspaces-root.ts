// file-ops/workspaces-root.ts — single resolver for the on-disk workspaces root.
//
// Every path under ~/.nodalai/workspaces/ (shared workspace, inbound channel
// media, community-skill store) MUST go through this helper. The env override
// exists for tests: vitest points NODALAI_WORKSPACES_ROOT at a temp dir so
// suites that drive executeJob with synthetic entities never write into the
// real home directory (5k+ empty <uuid>/shared dirs had accumulated there
// before this guard — one per test-run entity).

import { nodalHomeFolder } from '@nodal-agents/shared/nodal-instances';

/** Root directory holding one subtree per entity (`<root>/<entityId>/…`). */
export function workspacesRoot(): string {
  // NODALAI_WORKSPACES_ROOT, sinon <dossier de Nodal>/workspaces (NODALAI_HOME),
  // créé s'il manque avec sa propre liste (#1295) : ce qui est rangé dessous
  // n'hérite pas d'une entrée posée sur le dossier de Nodal.
  return nodalHomeFolder('workspaces');
}
