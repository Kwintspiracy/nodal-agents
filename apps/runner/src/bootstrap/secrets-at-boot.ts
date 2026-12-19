// bootstrap/secrets-at-boot.ts — what the runner does with the master key at
// boot, in the only order that is safe.
//
// The key check (`assertMasterKeyRestorable`, packages/db) runs HERE, where the
// key starts encrypting, and not only in `nodal-agents up`: a runner started
// without `up` (a container entrypoint, a supervisor, a developer) went straight
// to the two migrations below, whose first `encrypt` minted a new key when the
// file was missing — the database's existing secrets then unreadable for good,
// and the rows they encrypted next blessing that new key on the following
// start. It is the SAME function `up` calls (which keeps calling it, to say the
// error before spawning anything): one rule, at the boundary where a key is
// used.
//
// After the check, the key file exists, opens the database's secrets (or some
// of them, which the report counts), and is accepted for encryption in this
// process: the migrations' `encrypt` uses it, and nothing else creates a key.

import {
  assertMasterKeyRestorable,
  describeUnreadableSecrets,
  type AnyDrizzleDb,
} from '@nodal-agents/db';
import { migrateLlmKeysToEncrypted } from './migrate-llm-keys.ts';
import { migratePlaintextSecretsToEncrypted } from './migrate-plaintext-secrets.ts';

export async function prepareSecretsAtBoot(db: AnyDrizzleDb): Promise<void> {
  const report = await assertMasterKeyRestorable(db);
  // Secrets the key does not open do not stop the start; they are said, at
  // each start, counted by kind (never a value).
  if (report.unreadable.length > 0) console.warn(`[secrets] ${describeUnreadableSecrets(report)}`);

  // One-shot: encrypt any plaintext entity_llm_keys.api_key rows in place
  // (Brique 26). Idempotent — already-encrypted rows are skipped. Must run
  // BEFORE seedDefaultLlmKey so the seed inserts already-encrypted ciphertext.
  await migrateLlmKeysToEncrypted(db);

  // One-shot: same treatment for the credential columns that stayed in
  // plaintext until 2026-08-28 — channel_bindings.credentials,
  // agents.telegram_bot_token and webhook_triggers.secret. Idempotent, and must
  // run BEFORE the channel managers start so no poller reads a row mid-rewrite.
  await migratePlaintextSecretsToEncrypted(db);
}
