// queries/master-key-guard.ts — I-6: refuse to silently mint a new master key
// when encrypted data already depends on the missing one.
//
// @nodal-agents/secrets has no DB access, so it cannot tell "first boot, safe
// to generate" apart from "secrets.key was lost or restored from an incomplete
// backup, but the DB still has credentials / LLM keys encrypted with the
// ORIGINAL key". A fresh key in the second case makes every existing encrypted
// row unreadable for good. So a key is created HERE and nowhere else: `encrypt`
// and `decrypt` never create one (MASTER_KEY_ABSENT), and `encrypt` uses only
// a key this file accepted in the same process (MASTER_KEY_NOT_CHECKED).
//
// Called where the key starts being used: by the runner at boot, before its
// migrations encrypt anything (apps/runner/src/bootstrap/secrets-at-boot.ts),
// and by `up` before it spawns the runner and the dashboard, to say the error
// early. One function, both places.

import { credentials } from '../schema/credentials.ts';
import { entityLlmKeys } from '../schema/llm_keys.ts';
import { connectors } from '../schema/connectors.ts';
import { mcpServers } from '../schema/mcp.ts';
import { channelBindings } from '../schema/channel-bindings.ts';
import { agents } from '../schema/agents.ts';
import { webhookTriggers } from '../schema/webhooks.ts';
import { getAppSetting, setAppSetting } from '../repos/app-settings.ts';
import {
  acceptMasterKeyForEncryption,
  createMasterKeyFile,
  decryptsWith,
  isEncrypted,
  masterKeyCheckValue,
  masterKeyMatchesCheck,
  masterKeyPath,
  masterKeyAbsentError,
  readMasterKeyFile,
} from '@nodal-agents/secrets';
import type { AnyDrizzleDb } from '../client.ts';

export interface AssertMasterKeyRestorableOptions {
  /** Override the master key path — test-only. Defaults to the home's secrets.key. */
  keyPath?: string;
}

/** The `app_settings` key holding the master key's check value (FA-07). */
export const MASTER_KEY_CHECK_SETTING = 'master_key_check';

/** One stored secret, and what it is, for the message that names it. */
interface EncryptedValue {
  readonly what: string;
  readonly blob: string;
}

/**
 * Every value in the database that is encrypted with the master key. The
 * guard below needs to know whether ANY exists (a missing key would orphan
 * it) and, on an install that has no check value yet, whether the key file
 * opens them.
 */
async function encryptedValues(db: AnyDrizzleDb): Promise<EncryptedValue[]> {
  const out: EncryptedValue[] = [];
  const push = (what: string, blob: string | null | undefined): void => {
    if (blob && isEncrypted(blob)) out.push({ what, blob });
  };

  // credentials.payload is ALWAYS an encrypted blob once a row exists (see
  // schema/credentials.ts) — any row at all means a missing key would orphan it.
  for (const r of await db.select({ payload: credentials.payload }).from(credentials)) {
    push('a stored OAuth credential', r.payload);
  }

  // entity_llm_keys.apiKey is '' until a key is set, then either plaintext
  // (pre-Brique-26 legacy rows, never touched by secrets.key) or encrypted.
  // Only the encrypted ones depend on the key.
  for (const r of await db.select({ apiKey: entityLlmKeys.apiKey }).from(entityLlmKeys)) {
    push('a stored LLM API key', r.apiKey);
  }

  // SEC-4 (audit sécu 2026-07-07): the OTHER AES-GCM-encrypted surfaces, or an
  // install whose ONLY secrets are a connector or MCP server (no OAuth
  // credential / LLM key) would still get a silent re-mint. connectors.api_key
  // and mcp_servers.api_key are enc:-prefixed blobs; mcp_servers.env_vars is a
  // JSON map whose VALUES are individually encrypted (create-mcp.ts).
  for (const r of await db.select({ apiKey: connectors.apiKey }).from(connectors)) {
    push('a stored connector API key', r.apiKey);
  }
  const mcpRows = await db
    .select({ apiKey: mcpServers.apiKey, envVars: mcpServers.envVars })
    .from(mcpServers);
  for (const r of mcpRows) {
    push('a stored MCP server secret', r.apiKey);
    for (const v of Object.values((r.envVars ?? {}) as Record<string, unknown>)) {
      if (typeof v === 'string') push('a stored MCP server secret', v);
    }
  }

  // Channel credentials + the transitional Telegram column, encrypted at rest
  // since 2026-08-28. A Telegram-only setup has no OAuth credential and may run
  // on an env-provided LLM key: without these it would sail past the guard and
  // get a silent re-mint, killing every bot at once. Legacy PLAINTEXT rows are
  // skipped: they do not depend on the key.
  const bindingRows = await db
    .select({ credentials: channelBindings.credentials })
    .from(channelBindings);
  for (const r of bindingRows) push('a stored channel credential', r.credentials);
  for (const r of await db.select({ botToken: agents.telegramBotToken }).from(agents)) {
    push('a stored channel credential (bot token)', r.botToken);
  }

  // webhook_triggers.secret is the inbound bearer credential; losing the key
  // makes every configured webhook un-authenticatable (a permanent 404).
  for (const r of await db.select({ secret: webhookTriggers.secret }).from(webhookTriggers)) {
    push('a stored webhook secret', r.secret);
  }
  return out;
}

/** What a start found: the secrets the key on disk does not open, counted by kind. */
export interface MasterKeyReport {
  readonly keyPath: string;
  /** Every encrypted value the database holds. */
  readonly total: number;
  /** Those that do not open with the key, by kind (never a value). */
  readonly unreadable: readonly { readonly what: string; readonly count: number }[];
}

/** The state of the key file against the database. Reads, changes nothing. */
async function inspect(
  db: AnyDrizzleDb,
  keyPath: string,
): Promise<{
  readonly onDisk: Buffer | null;
  readonly stored: string;
  readonly values: readonly EncryptedValue[];
}> {
  return {
    onDisk: readMasterKeyFile(keyPath),
    stored: await getAppSetting(db, MASTER_KEY_CHECK_SETTING),
    values: await encryptedValues(db),
  };
}

/**
 * The key `key` against the values of the database: refused when there are
 * values and it opens NONE of them, else the report of those it does not open.
 */
function judge(
  keyPath: string,
  key: Buffer,
  stored: string,
  values: readonly EncryptedValue[],
): MasterKeyReport {
  const closed = values.filter((v) => !decryptsWith(v.blob, key));
  if (values.length > 0 && closed.length === values.length) {
    throw wrongKeyError(keyPath, stored !== '' && !masterKeyMatchesCheck(stored, key));
  }
  const counts = new Map<string, number>();
  for (const v of closed) counts.set(v.what, (counts.get(v.what) ?? 0) + 1);
  return {
    keyPath,
    total: values.length,
    unreadable: [...counts].map(([what, count]) => ({ what, count })),
  };
}

/**
 * The master key file and the database must belong together. Called by the
 * runner at boot before anything encrypts, and by `up` before it spawns
 * anything (see the head of this file). The ONLY place a key file is created.
 *
 *   - No key file: refused when the database holds an encrypted value
 *     (a new key would leave them unreadable, I-6); otherwise the key is
 *     created here.
 *   - A key file that opens NONE of the encrypted values the database holds:
 *     refused (`wrongKeyError`), nothing written. Every secret would be
 *     unreadable, and every new one written with a key the data does not know.
 *   - A key file that opens SOME: Nodal starts, as it always did, and the
 *     report counts the others by kind (`describeUnreadableSecrets`), at each
 *     start, until they are put right. Values that were already unreadable do
 *     not stop an install from running.
 *   - An unusable key file: `StateFileError`, from its reader.
 *
 * The check value (a known text encrypted with the key) is written only for a
 * key that opens at least one value, or when the database holds none. The key
 * is then accepted for encryption in this process.
 */
export async function assertMasterKeyRestorable(
  db: AnyDrizzleDb,
  options: AssertMasterKeyRestorableOptions = {},
): Promise<MasterKeyReport> {
  const keyPath = options.keyPath ?? masterKeyPath();
  const { onDisk, stored, values } = await inspect(db, keyPath);
  let key: Buffer;
  if (onDisk === null) {
    const first = values[0];
    if (first) throw missingKeyError(keyPath, first.what);
    key = createMasterKeyFile(keyPath);
  } else {
    key = onDisk;
  }
  const report = judge(keyPath, key, stored, values);
  if (stored === '' || !masterKeyMatchesCheck(stored, key)) {
    await setAppSetting(db, MASTER_KEY_CHECK_SETTING, masterKeyCheckValue(key));
  }
  acceptMasterKeyForEncryption(key, keyPath);
  return report;
}

/**
 * The same judgement, for a program that is not the start (the dashboard, the
 * bench): it never creates a key and never writes the check value. Accepts
 * the key on disk for encryption in this process when the start would, and
 * returns the same report; throws `MasterKeyError` `MASTER_KEY_ABSENT` when
 * there is no key file, and the start's refusals otherwise.
 */
export async function acceptMasterKeyFromDatabase(
  db: AnyDrizzleDb,
  options: AssertMasterKeyRestorableOptions = {},
): Promise<MasterKeyReport> {
  const keyPath = options.keyPath ?? masterKeyPath();
  const { onDisk, stored, values } = await inspect(db, keyPath);
  if (onDisk === null) throw masterKeyAbsentError(keyPath);
  const report = judge(keyPath, onDisk, stored, values);
  acceptMasterKeyForEncryption(onDisk, keyPath);
  return report;
}

/** The report in one line, starting with its code; never a value. */
export function describeUnreadableSecrets(report: MasterKeyReport): string {
  const closed = report.unreadable.reduce((n, u) => n + u.count, 0);
  const list = report.unreadable.map((u) => `${u.count} × ${u.what}`).join(', ');
  return (
    `MASTER_KEY_SOME_UNREADABLE: ${closed} of the ${report.total} secrets stored in the ` +
    `database do not open with the master key file ${report.keyPath}: ${list}. They were ` +
    'encrypted with another key. Nodal started; they stay unreadable until the key they ' +
    'were encrypted with is put back, or until they are entered again.'
  );
}

function missingKeyError(keyPath: string, what: string): Error {
  return new Error(
    `${keyPath} is missing, but the database already has ${what} encrypted with it. ` +
      'Generating a NEW key here would make every existing credential / LLM key permanently ' +
      'undecryptable, with no further warning. Restore the original secrets.key from a backup ' +
      'before running `nodal-agents up` again. If you intend to start fresh, delete the ' +
      'affected rows (or wipe the database) first, then retry.',
  );
}

function wrongKeyError(keyPath: string, hadCheck: boolean): Error {
  const evidence = hadCheck
    ? "none of the secrets stored in the database opens with it, nor the database's key check"
    : 'none of the secrets stored in the database opens with it';
  return new Error(
    `The master key file ${keyPath} is not the key this database was encrypted with: ` +
      `${evidence}.\n` +
      'Nothing was changed and Nodal did not start: with this key, every stored credential, ' +
      'LLM key and bot token would be unreadable.\n' +
      'Put back the secrets.key that belongs to this database (from the machine or the backup ' +
      'the database came from), then run `nodal-agents up` again.',
  );
}
