// loopback.ts — the ports `up` serves to a browser are held on BOTH loopback addresses.
//
// A browser is given `http://localhost:<port>` for the dashboard (the launch
// link, the OAuth redirect addresses saved at the providers) and for the runner
// (`APP_URL`). Which loopback address that name gives first is the system's
// choice; on some machines it is `::1`. Nodal's servers listen on one address
// (`bind`), so the other one is held by a twin that relays to them: the
// mechanism is `@nodal-agents/shared/loopback-twin`, and the runner hosts the
// twins of both ports (apps/runner/src/lib/loopback-twins.ts).
//
// Which ports, and why these:
//   web       the dashboard: every address a person or a provider is given
//   runner    `APP_URL`, the address the runner is known under
//   postgres  NOT here: no browser speaks to it, and it is not HTTP
//
// This file is the launcher's half: which twins to ask for, what their
// addresses are at the moment `up` decides, and what a person is told.

import { bindAddress } from '@nodal-agents/shared/own-server';
import {
  formatLoopbackAddress,
  loopbackTwinOf,
  probeLoopbackAddress,
  type LoopbackAddressState,
  type LoopbackTwinSpec,
} from '@nodal-agents/shared/loopback-twin';
import type { Config } from './config.ts';

/** The services whose port a browser reaches by `localhost`. */
export const BROWSER_SERVICES = ['web', 'runner'] as const;
export type BrowserService = (typeof BROWSER_SERVICES)[number];

export interface InstallTwin {
  readonly service: BrowserService;
  readonly spec: LoopbackTwinSpec;
}

/**
 * The twins this install needs, one per browser port. Both servers listen on
 * the address of `bind` (127.0.0.1 or 0.0.0.0), so each twin listens on ::1
 * and relays to 127.0.0.1: never a wildcard, so no mode is exposed further.
 */
export function installLoopbackTwins(config: Pick<Config, 'bind' | 'ports'>): InstallTwin[] {
  const bind = bindAddress(config.bind);
  const twin = loopbackTwinOf(bind);
  if (twin === null) {
    // Unreachable through `bindAddress`, whose two answers both need a twin.
    // Said rather than read as "nothing to hold" (invariant #4).
    throw new Error(`No loopback twin is defined for the bind address ${bind}.`);
  }
  return BROWSER_SERVICES.map((service) => ({
    service,
    spec: { port: config.ports[service], listen: twin.listen, target: twin.target },
  }));
}

/** What the runner receives: the specs, as LOOPBACK_TWINS. */
export function loopbackTwinsEnv(config: Pick<Config, 'bind' | 'ports'>): string {
  return JSON.stringify(installLoopbackTwins(config).map((t) => t.spec));
}

/** One twin address as `up` found it, with who holds it when that was measured. */
export interface TwinReading extends InstallTwin {
  readonly state: LoopbackAddressState;
  /** The pid listening there, when the system says (Windows); null otherwise. */
  readonly heldBy: number | null;
}

/** Read every twin address of the install, now. */
export async function readLoopbackTwins(
  config: Pick<Config, 'bind' | 'ports'>,
  measure: {
    probe?: typeof probeLoopbackAddress;
    holderOf?: (address: string, port: number) => Promise<number | null>;
  } = {},
): Promise<TwinReading[]> {
  const probe = measure.probe ?? probeLoopbackAddress;
  const readings: TwinReading[] = [];
  for (const twin of installLoopbackTwins(config)) {
    const state = await probe(twin.spec.listen, twin.spec.port);
    const heldBy =
      state.state === 'in_use' && measure.holderOf
        ? await measure.holderOf(twin.spec.listen, twin.spec.port)
        : null;
    readings.push({ ...twin, state, heldBy });
  }
  return readings;
}

const SERVICE_NAME: Record<BrowserService, string> = {
  web: "the dashboard's port",
  runner: "the runner's port",
};

/**
 * What `up` does with the readings, and what it says.
 *
 *   in use       REFUSE to start. That program is exactly what this rule keeps
 *                out, and moving Nodal to another port would protect nothing:
 *                the addresses a browser and the OAuth providers keep
 *                (`localhost:<port>`) would still lead to it.
 *   absent       start, and say once that this machine has no IPv6 loopback:
 *                nobody can listen there, so there is nothing to hold.
 *   unavailable  left to the port rotation, like a reserved IPv4 port: a port
 *                is free only when both its addresses are (`isPortBindable`).
 *   free         nothing to say: the runner holds it once started.
 */
export function loopbackVerdict(
  readings: readonly TwinReading[],
  configFile: string,
): { refusal: string | null; notice: string | null } {
  const taken = readings.filter((r) => r.state.state === 'in_use');
  const absent = readings.find((r) => r.state.state === 'absent');
  const notice =
    absent === undefined
      ? null
      : `IPv6 loopback absent on this machine (${absent.state.state === 'absent' ? absent.state.code : ''}): ` +
        'nobody can listen on ::1, so Nodal-Agents holds 127.0.0.1 only.';
  if (taken.length === 0) return { refusal: null, notice };
  const lines = taken.map((r) => {
    const where = formatLoopbackAddress(r.spec.listen, r.spec.port);
    const who = r.heldBy === null ? 'another program' : `pid ${r.heldBy}`;
    return `  - ${where}, the other loopback address of ${SERVICE_NAME[r.service]}, is held by ${who}`;
  });
  const ports = taken.map((r) => r.spec.port).join(', ');
  const refusal = [
    'Another program listens where a browser looks for Nodal-Agents:',
    ...lines,
    '',
    '  A browser that opens this port by the name localhost can be led to that address first,',
    '  and would then talk to that program instead of Nodal-Agents. Nodal-Agents will not',
    '  start while it is there. Moving to another port would not help: the addresses your',
    '  browser and the services you connected keep still name this one.',
    '',
    `  Stop that program (if it is an earlier Nodal-Agents: \`nodal-agents down\`), or`,
    `  change the port${taken.length === 1 ? '' : 's'} (${ports}) in ${configFile}.`,
  ].join('\n');
  return { refusal, notice };
}
