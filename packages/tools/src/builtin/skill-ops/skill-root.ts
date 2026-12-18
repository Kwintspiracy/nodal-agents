// skill-ops/skill-root.ts — where an installed skill lives on disk, checked.
//
// Split out of skill-files.ts so the file tools' write scope (`writeScopeOf`,
// file-ops/workspace.ts) can resolve a skill folder without importing the
// skill tools, which import the workspace module themselves.

import { realpath } from 'node:fs/promises';
import { resolve as resolvePath, isAbsolute } from 'node:path';
import type { ToolContext } from '../../types';

/** Slug shape mirrors the open spec: lowercase alphanumerics + single hyphens. */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class SkillFileError extends Error {
  readonly code:
    | 'skill_store_unavailable'
    | 'invalid_slug'
    | 'skill_not_assigned'
    | 'skill_not_installed'
    | 'path_escape';
  constructor(
    code:
      | 'skill_store_unavailable'
      | 'invalid_slug'
      | 'skill_not_assigned'
      | 'skill_not_installed'
      | 'path_escape',
    message: string,
  ) {
    super(message);
    this.name = 'SkillFileError';
    this.code = code;
  }
}

/**
 * Resolve the canonical, existing root directory of an installed skill, after
 * verifying (1) the store is configured, (2) the slug is well-formed, (3) the
 * agent actually holds this skill, and (4) the skill is installed on disk.
 */
export async function resolveSkillRoot(
  ctx: Pick<ToolContext, 'skillStoreDir' | 'assignedSkillSlugs'>,
  slug: string,
): Promise<string> {
  if (!ctx.skillStoreDir || !isAbsolute(ctx.skillStoreDir)) {
    throw new SkillFileError(
      'skill_store_unavailable',
      'The skill store is not available in this environment.',
    );
  }
  if (!SLUG_RE.test(slug)) {
    throw new SkillFileError(
      'invalid_slug',
      `Invalid skill slug "${slug}". Use the skill's slug (lowercase, hyphenated).`,
    );
  }
  const assigned = ctx.assignedSkillSlugs ?? [];
  if (!assigned.includes(slug)) {
    throw new SkillFileError(
      'skill_not_assigned',
      `Skill "${slug}" is not assigned to this agent, so its files cannot be read. ` +
        `Assigned skills: ${assigned.length ? assigned.join(', ') : '(none)'}.`,
    );
  }
  const root = resolvePath(ctx.skillStoreDir, slug);
  try {
    return await realpath(root);
  } catch {
    throw new SkillFileError(
      'skill_not_installed',
      `Skill "${slug}" has no files in the skill store (not installed, or install incomplete).`,
    );
  }
}
