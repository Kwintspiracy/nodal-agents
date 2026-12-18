// install-probes.ts — the probes `up` sends to the install's own servers.
//
// Every one carries the install's secret, so every one goes to the address the
// server LISTENS on (`installServerUrl`, @nodal-agents/shared/own-server),
// never to a name. They are built from the config, never from an address
// handed in: the address a person is shown (`http://localhost:<web>`) has no
// way to reach a probe, and `runUp` has no address of its own to pass.

import { installServerUrl } from '@nodal-agents/shared/own-server';
import type { Config } from './config.ts';
import { assertWebRenders, waitForHealth } from './processes.ts';
import { probeRunnerHealth, type HealthProbeResult } from './watchdog.ts';

export interface InstallProbes {
  /** Waits for the runner's /api/health within `budgetMs`. */
  waitForRunner(budgetMs: number): Promise<void>;
  /** Waits for the dashboard's /api/health within `budgetMs`. */
  waitForWeb(budgetMs: number): Promise<void>;
  /** Proves the dashboard renders its home page within `budgetMs`. */
  assertWebRenders(budgetMs: number): Promise<void>;
  /** One reading of the runner's health (the watchdog's probe). */
  runnerHealth(): Promise<HealthProbeResult>;
}

export function installProbes(
  config: Pick<Config, 'bind' | 'ports' | 'workerSecret'>,
): InstallProbes {
  const web = installServerUrl(config, 'web');
  const runner = installServerUrl(config, 'runner');
  const secret = config.workerSecret;
  return {
    waitForRunner: (budgetMs) => waitForHealth(runner, budgetMs, secret),
    waitForWeb: (budgetMs) => waitForHealth(web, budgetMs, secret),
    assertWebRenders: (budgetMs) => assertWebRenders(web, budgetMs, secret),
    runnerHealth: () => probeRunnerHealth(runner, secret),
  };
}
