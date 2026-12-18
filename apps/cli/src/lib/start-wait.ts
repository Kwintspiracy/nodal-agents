// start-wait.ts — `up` waits for its services to be ready, and stops waiting
// as soon as one of them ends.
//
// A service that refuses to start (the runner or the dashboard on a master key
// that does not belong to the database, a Nodal folder that cannot be private,
// a database that does not answer) ENDS its process, with its code and reason
// in its log. The readiness probes only ask a port: alone, they went on asking
// until their budget ran out (300 s by default), then said "Health check timed
// out" with advice about a slow first run. The wait is the race between the
// probes and the end of each service: an end comes out at once, as
// `ServiceStoppedAtStartError`, naming the service and how it ended, so that
// `up` shows that service's log instead of advice that does not apply.

/** How a process ended, as execa reports it. */
export interface ProcessEnd {
  readonly exitCode?: number | undefined;
  readonly signal?: string | undefined;
}

export interface StartingService {
  readonly name: string;
  /** Settles when the service's process ends (an execa result promise). */
  readonly ended: PromiseLike<ProcessEnd>;
}

export class ServiceStoppedAtStartError extends Error {
  readonly code = 'SERVICE_STOPPED_AT_START';
  constructor(
    readonly service: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
  ) {
    super(
      `SERVICE_STOPPED_AT_START: the ${service} stopped during its start (` +
        (signal !== null
          ? `signal ${signal}`
          : exitCode !== null
            ? `exit code ${exitCode}`
            : 'its exit was not reported') +
        `). Its log says why.`,
    );
    this.name = 'ServiceStoppedAtStartError';
  }
}

/**
 * `ready` as it settles, unless one of `services` ends first: then
 * `ServiceStoppedAtStartError` for the first that ended. An end after `ready`
 * settled changes nothing.
 */
export async function untilReadyOrStopped<T>(
  ready: Promise<T>,
  services: readonly StartingService[],
): Promise<T> {
  let settled = false;
  const stopped = new Promise<never>((_, reject) => {
    for (const s of services) {
      Promise.resolve(s.ended).then(
        (end) => {
          if (!settled) {
            reject(
              new ServiceStoppedAtStartError(s.name, end?.exitCode ?? null, end?.signal ?? null),
            );
          }
        },
        () => {
          if (!settled) reject(new ServiceStoppedAtStartError(s.name, null, null));
        },
      );
    }
  });
  // Settled by `ready` first: the rejection that may come later is nobody's.
  stopped.catch(() => undefined);
  try {
    return await Promise.race([ready, stopped]);
  } finally {
    settled = true;
  }
}
