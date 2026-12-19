// stack-both-loopbacks.real.test.ts — the stack `up` started answers the same
// on both loopback addresses of each port it holds twice (#1258).
//
// Each server of the install holds the other loopback address of its port
// itself (INSTALL_PORT_ADDRESSES: web and runner; the runner in its `main()`,
// the dashboard in its `register()`). This reads the RUNNING stack, as `up`
// started it with its config.json: for every service with a twin, the same
// request (its health route, with the install's proof, as the product's own
// probes send it) by its served address and by its twin. Both must give the
// same status, type and body, and the served one must be healthy: an answer
// by the twin that differs, or none, is red.
//
// It needs a stack running from the default install folder: it runs in the
// CI's e2e job (NODAL_RUNNING_STACK=1, after `up` and the journeys), skipped
// everywhere else, and says so in its title. Asked for and unable to run
// (no config.json, no IPv6 loopback), it fails: nothing would be proved.

import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  INSTALL_PORT_ADDRESSES,
  LOOPBACK_V6,
  probeLoopbackAddress,
  type TwinnedService,
} from '@nodal-agents/shared/loopback-twin';
import { CONFIG_FILE, readConfig } from '../lib/config.ts';
import { installProof } from '../lib/install-proof.ts';

const ASKED = process.env['NODAL_RUNNING_STACK'] === '1';
const config = ASKED ? readConfig() : null;
const V6 = ASKED ? (await probeLoopbackAddress(LOOPBACK_V6, 0)).state !== 'absent' : false;
if (ASKED && (config === null || !V6)) {
  throw new Error(
    `NODAL_RUNNING_STACK=1 but ${config === null ? `no readable ${CONFIG_FILE} ` : ''}${V6 ? '' : 'no IPv6 loopback'}: nothing would be proved.`,
  );
}
const skipped = ASKED
  ? ''
  : ' [SKIPPED: needs NODAL_RUNNING_STACK=1 and a running stack; runs in the CI e2e job]';

/** The health route of each server with a twin. */
const HEALTH: Record<TwinnedService, string> = {
  web: '/api/health',
  runner: '/api/health',
};

interface Answer {
  status: number | string;
  type: string;
  body: string;
}

/** One GET, its status, content type and body; an error is its code, in `status`. */
function get(
  host: string,
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<Answer> {
  return new Promise((done) => {
    const req = request({ host, port, path, headers, timeout: 15_000 }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () =>
        done({ status: res.statusCode ?? 0, type: res.headers['content-type'] ?? '', body }),
      );
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 s')));
    req.on('error', (err: NodeJS.ErrnoException) =>
      done({ status: err.code ?? err.message, type: '', body: '' }),
    );
    req.end();
  });
}

describe(`the running stack answers alike on both loopback addresses${skipped} @cap:installer-et-demarrer/moteur`, () => {
  it.skipIf(!ASKED)(
    'every service with a twin: the same health request gets the same status, type and body by its served address and by its twin, and is healthy',
    async () => {
      if (config === null) throw new Error('unreachable: checked at load');
      const proof = installProof(config.workerSecret);
      const answers: Record<string, { served: Answer; twin: Answer }> = {};
      for (const [name, { served, twin }] of Object.entries(INSTALL_PORT_ADDRESSES)) {
        if (twin === null) continue;
        const service = name as TwinnedService;
        const port = config.ports[service];
        answers[service] = {
          served: await get(served, port, HEALTH[service], proof),
          twin: await get(twin, port, HEALTH[service], proof),
        };
      }
      // What each served address answered, healthy, is what its twin must answer.
      const expected = Object.fromEntries(
        Object.entries(answers).map(([name, a]) => {
          const healthy = { ...a.served, status: 200 };
          return [name, { served: healthy, twin: healthy }];
        }),
      );
      expect(Object.keys(answers).sort()).toEqual(['runner', 'web']);
      expect(answers).toEqual(expected);
    },
    60_000,
  );
});
