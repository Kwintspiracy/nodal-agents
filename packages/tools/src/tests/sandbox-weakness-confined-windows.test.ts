// sandbox-weakness-confined-windows.test.ts — une faiblesse que la sonde
// mesure n'éteint jamais le bac à sable (#1243, relecture de #1249).
//
// « Indisponible » veut dire que les commandes tournent SANS confinement
// (`chooseConfinement`). Une sonde qui rendait indisponible parce qu'UNE
// frontière tenait mal (une machine hors ligne au démarrage, un fichier de
// Nodal lisible, la base sur son mot de passe livré) retirait donc toutes les
// autres. Ce test passe par le VRAI chemin : la vraie sonde de `mxcBackend`
// (un faux SDK résolu par le vrai courtier, test-kit fake-mxc-sdk.ts), le vrai
// bac à sable du processus (`createSandbox`), le vrai périmètre de job et le
// vrai moteur shell. Il affirme le RÉGIME de la commande lancée après la
// sonde, et la demande que MXC a reçue pour son conteneur.
//
// Windows seulement : l'hôte de job lance les commandes par cmd.exe.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JobProcessScope,
  MXC_BACKEND_NAME,
  createSandbox,
  mxcBackend,
  noWorkspaceSandbox,
  PROBE_MEASURES,
} from '@nodal-agents/sandbox';
import { LEGACY_PG_PASSWORD } from '@nodal-agents/shared/nodal-config';
import { bareMxcProxy, fakeMxcSdk } from '@nodal-agents/test-kit';
import { runShellCommand } from '../builtin/shell-engine';
import { buildChildEnv } from '../builtin/child-env';

describe.runIf(process.platform === 'win32')(
  'runShellCommand — a weakness the probe measured leaves the command CONFINED (Windows) @cap:executer-une-commande/moteur',
  () => {
    let home: string;
    let cwd: string;
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'nodal-weak-home-'));
      cwd = mkdtempSync(join(tmpdir(), 'nodal-weak-cwd-'));
      for (const name of ['NODALAI_HOME', 'DATABASE_URL']) saved[name] = process.env[name];
      process.env['NODALAI_HOME'] = home;
      delete process.env['DATABASE_URL'];
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      for (const d of [home, cwd]) rmSync(d, { recursive: true, force: true });
    });

    it.each([
      {
        machine: 'offline at start (no route: the egress check measures nothing)',
        network: { offline: true },
        prepare: (): void => undefined,
        weaknesses: ['SANDBOX_EGRESS_UNVERIFIED'],
      },
      {
        machine:
          "whose filter lets a direct connection out, Nodal's secret files read, the shipped database password",
        network: {},
        prepare: (): void => {
          writeFileSync(join(home, 'config.json'), '{"fake":true}');
          writeFileSync(join(home, 'secrets.key'), 'FAKE');
          process.env['DATABASE_URL'] =
            `postgres://nodalai:${LEGACY_PG_PASSWORD}@127.0.0.1:25432/nodalai`;
        },
        weaknesses: [
          'SANDBOX_EGRESS_OPEN',
          'SANDBOX_NODAL_SECRETS_READABLE',
          'SANDBOX_DATABASE_PASSWORD_KNOWN',
        ],
      },
    ])(
      'a machine $machine: the sandbox stays available with the limits named, and the next command runs in a container MXC is asked to confine',
      async ({ network, prepare, weaknesses }) => {
        prepare();
        const sdk = fakeMxcSdk('run', network);
        const proxy = await bareMxcProxy();
        const logged: Array<{ code: string; fields: Record<string, unknown> }> = [];
        const sandbox = createSandbox(
          mxcBackend(
            sdk.load,
            'proxy',
            process.execPath,
            () => Promise.resolve(proxy),
            sdk.sdkFrom,
          ),
          { log: (code, fields) => logged.push({ code, fields }) },
        );
        const scope = new JobProcessScope(`weak-${randomUUID()}`, sandbox);
        try {
          const status = await sandbox.status();
          expect(status, JSON.stringify(status)).toMatchObject({
            state: 'available',
            backend: MXC_BACKEND_NAME,
          });
          const limitCodes =
            status.state === 'available'
              ? (status.limits ?? []).map((l) => l.slice(0, l.indexOf(':')))
              : [];
          expect(limitCodes.slice(0, weaknesses.length)).toEqual(weaknesses);
          // Le journal du runner le dit au propriétaire : SANDBOX_ACTIVE, avec
          // ces limites, puis SANDBOX_WEAKENED avec les faiblesses ; jamais
          // SANDBOX_UNAVAILABLE.
          const limits = status.state === 'available' ? (status.limits ?? []) : [];
          expect(logged).toEqual([
            { code: 'SANDBOX_ACTIVE', fields: { backend: MXC_BACKEND_NAME, limits } },
            {
              code: 'SANDBOX_WEAKENED',
              fields: { weaknesses: limits.slice(0, weaknesses.length) },
            },
          ]);

          const r = await runShellCommand({
            target: { file: process.execPath, args: ['-e', "process.stdout.write('ran')"] },
            cwd,
            timeoutMs: 60_000,
            env: buildChildEnv(process.env),
            confinement: { writableRoots: [cwd], workspace: noWorkspaceSandbox },
            scope,
          });
          expect(r.outcome).toEqual({ kind: 'exit', exitCode: 0 });
          expect(r.stdout).toBe('ran');
          expect(r.confinement).toMatchObject({ kind: 'confined', backend: MXC_BACKEND_NAME });
          // La demande du conteneur de la commande (la première est celle de la
          // sonde) : le régime réseau de la forme, intact.
          const received = sdk.received();
          expect(received).toHaveLength(2);
          const request = received[1]!;
          expect(request['network']).toEqual({
            egress: { default: 'deny' },
            ingress: { default: 'allow', hostLoopback: 'allow' },
          });
          expect(request['environment']).toMatchObject({
            HTTPS_PROXY: proxy.url,
            HTTP_PROXY: proxy.url,
            NO_PROXY: 'localhost,127.0.0.1,::1',
          });
          expect((request['filesystem'] as { readwritePaths: string[] }).readwritePaths).toContain(
            cwd,
          );
        } finally {
          await scope.close();
          await proxy.close();
          sdk.cleanup();
        }
      },
      180_000,
    );

    // Relecture de #1249, passe 2 (P1) : une mesure qui LÈVE ne remonte jamais
    // au `catch` de la sonde. Chaque mesure, remplacée par une version qui lève,
    // rend sa limite `…_UNVERIFIED` ; le bac à sable reste disponible et la
    // commande suivante est confinée.
    it.each(PROBE_MEASURES.map((m, i) => [m.unverified, i] as const))(
      'the measure behind %s throws: available with that limit, and the next command is confined',
      async (code, i) => {
        const sdk = fakeMxcSdk('run');
        const proxy = await bareMxcProxy();
        const measures = PROBE_MEASURES.map((m, j) =>
          j === i ? { ...m, measure: () => Promise.reject(new Error('boom')) } : m,
        );
        const sandbox = createSandbox(
          mxcBackend(
            sdk.load,
            'proxy',
            process.execPath,
            () => Promise.resolve(proxy),
            sdk.sdkFrom,
            measures,
          ),
          { log: () => undefined },
        );
        const scope = new JobProcessScope(`throws-${randomUUID()}`, sandbox);
        try {
          const status = await sandbox.status();
          expect(status, JSON.stringify(status)).toMatchObject({
            state: 'available',
            backend: MXC_BACKEND_NAME,
          });
          const m = PROBE_MEASURES[i]!;
          expect(status.state === 'available' && status.limits).toContain(
            `${code}: the check that ${m.checks} did not run (boom)`,
          );
          const r = await runShellCommand({
            target: { file: process.execPath, args: ['-e', "process.stdout.write('ran')"] },
            cwd,
            timeoutMs: 60_000,
            env: buildChildEnv(process.env),
            confinement: { writableRoots: [cwd], workspace: noWorkspaceSandbox },
            scope,
          });
          expect(r.stdout).toBe('ran');
          expect(r.confinement).toMatchObject({ kind: 'confined', backend: MXC_BACKEND_NAME });
        } finally {
          await scope.close();
          await proxy.close();
          sdk.cleanup();
        }
      },
      180_000,
    );
  },
);
