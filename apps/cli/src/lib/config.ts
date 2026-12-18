// config.ts — config schema, read/write helpers, and config directory management

import { dirname, join } from 'path';
import { readFileSync, mkdirSync, existsSync, chmodSync } from 'fs';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { nodalHome, nodalHomeEntry } from '@nodal-agents/shared/nodal-home';
import { openNodalHome } from '@nodal-agents/shared/nodal-instances';
import { NodalConfigSchema, type NodalConfig } from '@nodal-agents/shared/nodal-config';
import {
  UNCHANGED,
  updateNodalConfig,
  type ConfigMutation,
  type ConfigObject,
} from '@nodal-agents/shared/nodal-config-file';

/**
 * Same restriction, for a DIRECTORY and everything created inside it.
 *
 * SECRET-002 (audit 2026-08-07). The file-level hardening above works — verified
 * with `icacls` on a real install: config.json and secrets.key each showed
 * `<user>:(F)` alone, inheritance stripped. But it was only ever applied to
 * those two files. The DIRECTORIES kept the profile's inherited ACL:
 *
 *   pg-data\  NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
 *             BUILTIN\Administrators:(I)(OI)(CI)(F)
 *             <user>:(I)(OI)(CI)(F)
 *
 * pg-data holds the entire database — transcripts, memory, connector tokens — so
 * a second standard account on the machine could read everything without ever
 * touching secrets.key. `(OI)(CI)` makes the grant inheritable so files created
 * later (new WAL segments, rotated logs) are covered too.
 */
function restrictDirToOwner(path: string): void {
  try {
    chmodSync(path, 0o700); // POSIX; no-op on Windows
  } catch {
    /* ignore */
  }
  if (process.platform !== 'win32') return;
  const user = process.env['USERNAME'] || process.env['USER'];
  if (!user) return;
  try {
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
      stdio: 'ignore',
    });
  } catch {
    /* best-effort: a directory we could not tighten is still usable */
  }
}

// ─── Schema ───────────────────────────────────────────────────────────────────

// Le schéma vit dans @nodal-agents/shared (nodal-config.ts) : le banc écrit lui
// aussi un config.json, celui de l'instance d'une campagne, et le CLI le relit.
export const ConfigSchema = NodalConfigSchema;

export type Config = NodalConfig;
export type LlmProvider = NonNullable<Config['llm']>['provider'];

// ─── Paths ────────────────────────────────────────────────────────────────────

// Le dossier de Nodal : `NODALAI_HOME`, ou `~/.nodalai` (packages/shared/src/nodal-home.ts).
// Lu une fois, au chargement : une valeur invalide fait échouer le CLI au
// démarrage (index.ts le dit proprement), jamais à mi-chemin d'un `up`.
export const CONFIG_DIR = nodalHome();
export const CONFIG_FILE = nodalHomeEntry('config.json');
export const PID_DIR = join(CONFIG_DIR, 'pids');
export const LOG_DIR = join(CONFIG_DIR, 'logs');
export const PG_DATA_DIR = join(CONFIG_DIR, 'pg-data');

export function ensureConfigDir(): void {
  // Le dossier lui-même d'abord, par la porte commune : inscrit au registre des
  // instances (le bac à sable des AUTRES le refuse dès lors), puis créé. S'il ne
  // peut pas l'être, le message nomme le dossier et la variable.
  openNodalHome();
  // NODALAI_CONFIG_PATH peut mettre config.json ailleurs que sous le dossier.
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  for (const dir of [CONFIG_DIR, PID_DIR, LOG_DIR, PG_DATA_DIR]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    // SECRET-002: applied on every call, not only at creation — existing
    // installs were made before this and would otherwise keep the inherited ACL
    // forever. Idempotent and cheap.
    restrictDirToOwner(dir);
  }
}

// ─── Read ─────────────────────────────────────────────────────────────────────

/**
 * The settings in config.json, or null when there is none or it does not
 * validate. Reads only: it used to add the missing secrets and write the file
 * back, from every command that read it (`mcp`, `open`, `init`), outside any
 * lock (review of #1251, pass 2). Those secrets are added by `up`, through
 * `updateConfig` (`mintMissingSecrets`), before anything uses them.
 */
export function readConfig(configFile: string = CONFIG_FILE): Config | null {
  if (!existsSync(configFile)) return null;
  let parsed: Config;
  try {
    const raw = JSON.parse(readFileSync(configFile, 'utf-8')) as unknown;
    parsed = ConfigSchema.parse(raw);
  } catch {
    return null;
  }

  // Best-effort tighten permissions on configs written before M-5. No-op on
  // Windows (chmod doesn't map to NTFS ACLs) and non-fatal on any error —
  // this is a defense-in-depth pass, not load-bearing for boot.
  if (configFile === CONFIG_FILE) {
    try {
      chmodSync(configFile, 0o600);
    } catch {
      /* best-effort */
    }
  }

  return parsed;
}

// ─── Write ────────────────────────────────────────────────────────────────────

/**
 * Change config.json: the ONE way the CLI writes it
 * (packages/shared/src/nodal-config-file.ts, which the dashboard goes through
 * too). `mutate` gets what the file holds at that moment, under its lock, and
 * returns it with only the fields it changes, or `UNCHANGED`. The file is
 * replaced whole, by rename, readable by its owner only (FA-5: mode 0600, and
 * an owner-only ACL on Windows, set before it takes the file's place).
 *
 * Under the start lock when `up` or `init` call it: the start lock first, then
 * this one, never the other way round.
 */
export async function updateConfig(
  mutate: ConfigMutation,
  configFile: string = CONFIG_FILE,
): Promise<ConfigObject | null> {
  return updateNodalConfig(configFile, mutate);
}

export { UNCHANGED };

/**
 * The settings `updateConfig` returned, validated; a named error when they do
 * not validate. Never replaced by defaults: the file holds this install's
 * secrets and its database password, and writing a default config over it
 * would lose them for good (invariant #4).
 */
export function parseConfig(raw: unknown, configFile: string = CONFIG_FILE): Config {
  const parsed = ConfigSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
  throw new Error(
    `CONFIG_INVALID: ${configFile} does not hold valid settings (${issue?.message ?? 'invalid'}${where}). ` +
      'Nothing was written. Fix that field, or run `nodal-agents init --force` to write new settings.',
  );
}

/**
 * The secrets a config made by an older version may lack, added without
 * touching anything else; `UNCHANGED` when both are there.
 *
 * - `serverActionsKey`: without it, Next.js server actions break across
 *   restarts ("Server action was not found").
 * - `authSecret`, DISTINCT from workerSecret (M-4): configs from before that
 *   fix have none (better-auth fell back to workerSecret). Minting it
 *   invalidates active better-auth sessions once — users sign in again.
 */
export function mintMissingSecrets(current: ConfigObject): ConfigObject | typeof UNCHANGED {
  const missing: ConfigObject = {};
  if (!present(current['serverActionsKey']))
    missing['serverActionsKey'] = randomBytes(32).toString('base64');
  if (!present(current['authSecret'])) missing['authSecret'] = randomBytes(32).toString('base64');
  return Object.keys(missing).length === 0 ? UNCHANGED : { ...current, ...missing };
}

function present(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}
