// nodal-config-file.ts — reading and writing `config.json`, for the CLI, the
// dashboard and the bench alike.
//
// The file goes through `state-files.ts` (atomic replace, last good copy, an
// unusable file is a refusal, never "absent"). This module adds what is proper
// to `config.json`: its schema, its serialisation, and the words a person reads
// when it is unusable. Every program that touches the file calls these
// functions; none opens it itself (the architecture test of this package
// refuses a direct write).

import { NodalConfigSchema, type NodalConfig } from './nodal-config';
import { OwnedLockError, takeOwnedLock, type OwnedLock } from './owned-lock';
import {
  createStateFile,
  readStateFile,
  replaceStateFile,
  StateFileError,
  type StateFileSpec,
  type StateFileWriteSeams,
} from './state-files';

function parseConfigText(text: string): NodalConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`it is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const parsed = NodalConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(the whole file)'}: ${i.message}`)
      .join('; ');
    throw new Error(`it does not match the expected settings (${issues})`);
  }
  return parsed.data;
}

export const NODAL_CONFIG_FILE: StateFileSpec<NodalConfig> = {
  label: "Nodal's configuration file",
  parse: parseConfigText,
  kind: 'keeps-last-good',
  recovery:
    'It holds the password of the database and the secrets of this install: do not delete it. ' +
    'Fix it by hand (it is JSON), or put back a copy from a backup, then run the command again.',
};

/** The bytes written for a config: what every writer writes, byte for byte. */
export function serializeNodalConfig(config: NodalConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The config at `path`, or null when there is NO file there. A file that
 * exists but cannot be read or does not match the schema throws
 * `StateFileError`: it is never answered as null.
 */
export function readNodalConfigFile(path: string): NodalConfig | null {
  return readStateFile(path, NODAL_CONFIG_FILE);
}

/**
 * Create the config of a NEW install at `path`. Refuses when a file is already
 * there (`StateFileError` `STATE_FILE_EXISTS`): creating is never a way to
 * replace.
 */
export function createNodalConfigFile(path: string, config: NodalConfig): void {
  createStateFile(path, serializeNodalConfig(config), NODAL_CONFIG_FILE);
}

/**
 * How long a change waits for another program changing the file (the CLI, the
 * dashboard, the bench) before it is refused. A change holds the file for the
 * time of one read and one write: milliseconds. Taking over the hold of a
 * program that died reads that program's birth mark, up to a PowerShell run
 * on Windows (150 to 200 ms, owned-lock.ts).
 */
const CONFIG_LOCK_WAIT_MS = 5_000;

/** The hold on `config.json` (owned-lock.ts), next to it. */
function nodalConfigLockPath(path: string): string {
  return `${path}.lock`;
}

export interface NodalConfigUpdateSeams extends StateFileWriteSeams {
  /** A shorter wait for the hold of another program (tests). */
  readonly lockWaitMs?: number;
}

/**
 * THE way to change `config.json`. `change` receives the config as it is on
 * disk now, while this program HOLDS the file (owned-lock.ts: one program at a
 * time, a dead holder taken over on proof), and returns it with its caller's
 * fields changed. It is a plain function: it cannot wait for anything while
 * the file is held (a question, a probe, a database), and its type refuses a
 * promise. It may throw to refuse the change: nothing is written. Returning
 * the config it was given writes nothing.
 *
 * Refused with STATE_FILE_BUSY when another program keeps the file past
 * `CONFIG_LOCK_WAIT_MS`, or holds it without being provably alive or dead.
 */
function absent(path: string): StateFileError {
  return new StateFileError(
    'STATE_FILE_ABSENT',
    path,
    `${NODAL_CONFIG_FILE.label} at ${path} does not exist: there is nothing to change. ` +
      'The CLI creates it on the first `nodal-agents up` (or `nodal-agents init`).',
  );
}

export async function updateNodalConfigFile(
  path: string,
  change: (current: NodalConfig) => NodalConfig,
  seams: NodalConfigUpdateSeams = {},
): Promise<NodalConfig> {
  // Nothing to change, and nothing to hold: the CLI creates the file. Read
  // again under the hold below, which decides.
  if (readNodalConfigFile(path) === null) throw absent(path);
  let hold: OwnedLock;
  try {
    hold = await takeOwnedLock(nodalConfigLockPath(path), {
      purpose: `a change of ${path}`,
      waitMs: seams.lockWaitMs ?? CONFIG_LOCK_WAIT_MS,
    });
  } catch (err) {
    if (!(err instanceof OwnedLockError)) throw err;
    // Held by another program (alive, or not provably gone): busy. The hold's
    // own file could not be made or read: a write failure, said as such.
    const busy = err.code !== 'LOCK_FAILED';
    throw new StateFileError(
      busy ? 'STATE_FILE_BUSY' : 'STATE_FILE_WRITE_FAILED',
      path,
      `${NODAL_CONFIG_FILE.label} at ${path} could not be changed: ${err.message}\n` +
        (busy
          ? 'Nothing was written. Try again once the other program is done.'
          : 'Nothing was written.'),
    );
  }
  try {
    const current = readNodalConfigFile(path);
    if (current === null) throw absent(path);
    const next = change(current);
    if (next === current) return current;
    replaceStateFile(path, serializeNodalConfig(next), NODAL_CONFIG_FILE, seams);
    return next;
  } finally {
    hold.release();
  }
}
