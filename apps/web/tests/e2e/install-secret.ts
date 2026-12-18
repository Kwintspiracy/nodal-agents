// install-secret.ts — the proof the e2e helpers carry, read where the stack reads it.
//
// Both servers admit no caller without the install's secret, in every auth
// mode (packages/auth/src/lib/request-origin.ts): a probe sends it as a bearer,
// and in the mode with no password the browser enters through a launch link
// made from it, which leaves the dashboard cookie in the saved state. It is
// read from the config.json of the stack under test (NODALAI_HOME, or the
// default home), the file the CLI started that stack from. Never logged.

import { readFileSync } from 'node:fs';
import { nodalHomeEntry } from '@nodal-agents/shared/nodal-home';
import { NodalConfigSchema, type NodalConfig } from '@nodal-agents/shared/nodal-config';
import { installServerUrl } from '@nodal-agents/shared/own-server';

/** The config.json of the stack under test, read with the CLI's own schema. */
function readInstallConfig(): NodalConfig {
  const path = nodalHomeEntry('config.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(
      `Cannot read ${path} (${(err as Error).message}): the install's secret lives there, ` +
        'and neither server admits a caller without it.',
    );
  }
  const parsed = NodalConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${path} is not a config.json of Nodal: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function installSecret(): string {
  return readInstallConfig().workerSecret;
}

/**
 * Where a probe carrying the secret is sent: the dashboard of the SAME install
 * (its config.json), on the address it listens on, never on a name
 * (@nodal-agents/shared/own-server). The browser keeps the project's
 * `baseURL`: that is the address a person uses.
 */
export function installProbeUrl(path: string): string {
  return `${installServerUrl(readInstallConfig(), 'web')}${path}`;
}

/** The header a probe of the stack sends. */
export function installProofHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${installSecret()}` };
}
