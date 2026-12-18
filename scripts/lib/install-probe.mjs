// install-probe.mjs — how a release smoke calls the dashboard of the install it
// booted (smoke-published.mjs, smoke-upgrade.mjs).
//
// The dashboard admits no caller without the install's secret, in every auth
// mode, the default one included (packages/auth/src/lib/request-origin.ts).
// The probe carries it, read from the config.json of the install under test
// at each call: an upgrade boots two versions on the same home, and the probe
// holds whatever that home holds. A config.json without a secret is refused
// before anything is sent (invariant #4): a probe without its proof would read
// every answer as a 401.
//
// The address is the one the dashboard listens on, never a name
// (packages/shared/src/own-server.ts): `localhost` may resolve to `::1`
// first, where the dashboard does not listen in loopback mode, and whatever
// answers there would get the secret. Both binds of config.json (`loopback`,
// `lan`) answer on 127.0.0.1.

import { readFileSync } from 'node:fs';

/** The headers that prove the caller, from the install's config.json. */
export function installProof(configPath) {
  const { workerSecret } = JSON.parse(readFileSync(configPath, 'utf8'));
  if (typeof workerSecret !== 'string' || workerSecret === '') {
    throw new Error(
      `${configPath} carries no workerSecret: the dashboard admits no caller without it`,
    );
  }
  return { authorization: `Bearer ${workerSecret}` };
}

/** The address of a server of the install, by its port. */
function addressOf(port, path) {
  return `http://127.0.0.1:${port}${path}`;
}

/** Wait until `path` answers 2xx with the install's proof. False at the deadline. */
export async function waitForInstall({ port, path, configPath, budgetMs }) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const headers = installProof(configPath);
    try {
      const res = await fetch(addressOf(port, path), {
        headers,
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false;
}

/** One request to `path`, with the install's proof. */
export async function fetchInstall({ port, path, configPath }) {
  return fetch(addressOf(port, path), {
    headers: installProof(configPath),
    signal: AbortSignal.timeout(30_000),
  });
}
