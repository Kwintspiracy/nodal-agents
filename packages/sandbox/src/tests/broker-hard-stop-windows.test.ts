// broker-hard-stop-windows.test.ts — ce que devient un conteneur du VRAI MXC
// quand son courtier est arrêté DUR (#1243, relecture de #1249, passe 5).
//
// Un courtier figé ne lit plus son entrée : la fermeture le laisse finir dans
// son délai de grâce, puis l'arrête par la poignée que Nodal tient sur lui
// (`MxcBroker.close`, TerminateProcess). Ses conteneurs ne reçoivent alors
// aucun ordre. Ce test MESURE sur la machine ce qu'ils deviennent.
//
// Mesuré le 18/12/2026 sur Windows 10.0.26300, palier base-container, sans
// élévation : l'hôte du conteneur meurt 29 à 39 ms après le courtier, sa
// commande avec lui. Deux choses peuvent l'emporter, et ce test ne les
// départage pas : l'entrée de l'hôte vient du courtier, et un hôte qui lit la
// fin de son entrée sort (job-host.ts) ; libuv range aussi les enfants non
// détachés d'un processus Node dans un objet de travail qui les tue à sa mort.
// Ce test redit le RÉSULTAT à chaque passage, et rougit le jour où il n'est
// plus vrai.
//
// Ce qu'il ne mesure pas : une ouverture encore en vol au moment de l'arrêt.
// Sur le vrai MXC, l'hôte répond à son ouverture avant qu'une liste des
// processus ne le voie (essayé : l'ouverture était déjà répondue) ; l'hôte en
// cours d'ouverture tient pourtant la même entrée, du même courtier.

import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mustDie, watchProcess, type ProcessWatch } from '@nodal-agents/test-kit';
import { mxcBackend } from '../windows-mxc';
import { tier } from './mxc-tier';

interface Row {
  ProcessId: number;
  ParentProcessId: number;
  CommandLine: string | null;
}

/** Les processus de la machine, avec leur parent et leur ligne de commande. */
async function processes(): Promise<Row[]> {
  const { stdout } = await promisify(execFile)(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as Row[];
}

/** Le courtier lancé par CE processus, attendu jusqu'à `ms`. */
async function ourBroker(ms: number): Promise<Row> {
  const started = Date.now();
  for (;;) {
    const found = (await processes()).find(
      (p) => p.ParentProcessId === process.pid && (p.CommandLine ?? '').includes('mxc-broker-'),
    );
    if (found) return found;
    if (Date.now() - started > ms) throw new Error('no broker started by this process');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Les hôtes de conteneur du courtier (ses enfants Node, sans les consoles). */
async function hostsOf(broker: number): Promise<number[]> {
  return (await processes())
    .filter((p) => p.ParentProcessId === broker && /node(\.exe)?"?\s/i.test(p.CommandLine ?? ''))
    .map((p) => p.ProcessId);
}

/** Ce que MXC exige pour lancer un conteneur Windows (sa validation le dit). */
const env = (): Record<string, string | undefined> =>
  Object.fromEntries(
    ['SYSTEMROOT', 'WINDIR', 'PATH', 'COMSPEC', 'LOCALAPPDATA', 'USERPROFILE'].map((n) => [
      n,
      process.env[n],
    ]),
  );

const AFTER = 'the hard stop of their broker';

describe.runIf(process.platform === 'win32' && tier === 'base-container')(
  'a broker stopped hard on the real MXC takes its containers with it (#1243, base-container tier) @cap:executer-une-commande/moteur',
  () => {
    it('an open container with a running command: the host and the command die with the broker', async () => {
      const backend = mxcBackend(undefined, 'deny-all');
      const watches: ProcessWatch[] = [];
      try {
        const opening = backend.openContainer([], env());
        // Observée tout de suite : un refus d'ouvrir se lit à `await opening`.
        opening.catch(() => undefined);
        const broker = await watchProcess((await ourBroker(60_000)).ProcessId);
        watches.push(broker);
        const container = await opening;
        const proc = await container.start({
          target: {
            command: `"${process.execPath}" -e "console.log('PID '+process.pid);setInterval(()=>{},1000)"`,
          },
          cwd: process.env['SYSTEMROOT']!,
          env: env(),
        });
        let out = '';
        const pid = await new Promise<number>((resolve) =>
          proc.stdout?.on('data', (d: Buffer | string) => {
            out += String(d);
            const m = /PID (\d+)/.exec(out);
            if (m) resolve(Number(m[1]));
          }),
        );
        const command = await watchProcess(pid);
        watches.push(command);
        const hosts = await hostsOf(broker.pid);
        expect(hosts).toHaveLength(1);
        const host = await watchProcess(hosts[0]!);
        watches.push(host);
        broker.kill();
        await mustDie(broker, 'the broker', 'its hard stop');
        await mustDie(host, 'the container host', AFTER);
        await mustDie(command, 'the command in the container', AFTER);
      } finally {
        for (const w of watches) {
          w.kill();
          w.release();
        }
        await backend.release(() => undefined);
      }
    }, 120_000);
  },
);
