import 'server-only';

import type { NodalConfig } from '@nodal-agents/shared/nodal-config';
import { readNodalConfigFile, updateNodalConfigFile } from '@nodal-agents/shared/nodal-config-file';
import { nodalConfigPath } from '@nodal-agents/shared/state-files';

/**
 * Path to the CLI's config file. Web and CLI co-exist on the same host;
 * both edit this file (CLI on `nodal-agents init`, web on Settings → Security).
 *
 * `<NODALAI_HOME>/config.json` — the home the CLI handed to this process — and
 * `NODALAI_CONFIG_PATH` still wins for this one file, for the CLI as well.
 */
export const NODALAI_CONFIG_PATH = nodalConfigPath();

/**
 * Read the config. Null means the file does NOT exist, and only that. A file
 * that exists but cannot be read or understood throws `StateFileError`, whose
 * message names the file and says how to recover: it is never reported as
 * missing, and the dashboard never advises `init` over it.
 *
 * Same reader as the CLI (`@nodal-agents/shared/nodal-config-file`).
 */
export function readNodalaiConfig(): NodalConfig | null {
  return readNodalConfigFile(NODALAI_CONFIG_PATH);
}

/**
 * Change the config: `change` receives it as it is on disk at the moment of
 * the write and returns it with the fields of its caller changed, and only
 * those. A form that read the config when it opened never writes that copy
 * back: what it decides from the config (the LAN refusal, the auth mode to
 * align) is decided inside `change`, on the config as it is then. `change` may
 * throw to refuse; nothing is written then. Returns the config as written.
 *
 * Same writer as the CLI (`updateNodalConfigFile`). Throws `StateFileError`:
 * `STATE_FILE_ABSENT` when there is no file (the CLI creates it, never the
 * web), `STATE_FILE_INVALID` / `STATE_FILE_UNREADABLE` when the file is
 * unusable or the change would make it invalid. Nothing is written in any of
 * those cases.
 */
export function updateNodalaiConfig(
  change: (current: NodalConfig) => NodalConfig,
): Promise<NodalConfig> {
  return updateNodalConfigFile(NODALAI_CONFIG_PATH, change);
}
