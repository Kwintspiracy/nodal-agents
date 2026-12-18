import 'server-only';

import { readFileSync, existsSync } from 'node:fs';
import { nodalHomeEntry } from '@nodal-agents/shared/nodal-home';
import { NodalConfigFileError, updateNodalConfig } from '@nodal-agents/shared/nodal-config-file';

/**
 * Path to the CLI's config file. Web and CLI co-exist on the same host;
 * both edit this file (CLI on `nodal-agents up` / `init`, web on Settings →
 * Security and Network).
 *
 * `<NODALAI_HOME>/config.json` — the home the CLI handed to this process — and
 * `NODALAI_CONFIG_PATH` still wins for this one file, for the CLI as well.
 */
export const NODALAI_CONFIG_PATH = nodalHomeEntry('config.json');

/**
 * Read the config JSON, for display. Returns null when the file is missing OR
 * malformed — callers decide whether that's a hard error or a soft "first-run".
 * Never the base of a write: a write decides on what the file holds at that
 * moment (`mergeNodalaiConfig`).
 */
export function readNodalaiConfig(): Record<string, unknown> | null {
  if (!existsSync(NODALAI_CONFIG_PATH)) return null;
  try {
    const raw = readFileSync(NODALAI_CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The fields a settings action changes, decided on what config.json holds at
 * the moment of the write. Throw `ConfigChangeRefused` to refuse on what it
 * holds (nothing is written).
 */
export type ConfigChange = (current: Record<string, unknown>) => Record<string, unknown>;

/** A settings change refused on what config.json holds: the action's result. */
export class ConfigChangeRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ConfigChangeRefused';
  }
}

/**
 * Write a settings change into config.json, through the one writer the CLI
 * uses too (packages/shared/src/nodal-config-file.ts): under the config lock,
 * on the file as it is at that moment, only the fields `change` returns
 * replaced, the file renamed into place, owner-only. A `nodal-agents up`
 * writing the database password or moved ports at the same moment loses
 * nothing, and neither does this change (review of #1251, pass 2: this used to
 * write back an object read earlier, and could erase the password).
 *
 * Throws `Error('cli_config_missing')` when there is no file: the CLI's `init`
 * or `up` is the canonical bootstrap, never the web.
 */
export async function mergeNodalaiConfig(change: ConfigChange): Promise<void> {
  await updateNodalConfig(NODALAI_CONFIG_PATH, (current) => {
    if (current === null) throw new Error('cli_config_missing');
    return { ...current, ...change(current) };
  });
}

/**
 * What a settings action answers when its write did not happen for a reason
 * the person can act on; null for anything else (the action's own error path).
 */
export function configWriteRefusal(err: unknown): { code: string; message: string } | null {
  if (err instanceof ConfigChangeRefused) return { code: err.code, message: err.message };
  if (err instanceof Error && err.message === 'cli_config_missing') {
    return {
      code: 'cli_config_missing',
      message: `Cannot find ${NODALAI_CONFIG_PATH} — run \`nodal-agents init\` first.`,
    };
  }
  if (err instanceof NodalConfigFileError) {
    return {
      code: err.code === 'CONFIG_LOCK_HELD' ? 'config_busy' : 'config_write_failed',
      message: err.message,
    };
  }
  return null;
}
