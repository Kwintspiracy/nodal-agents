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
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

/** Une commande qui dit son pid puis ne finit jamais. */
const PID_COMMAND = `"${process.execPath}" -e "console.log('PID '+process.pid);setInterval(()=>{},1000)"`;

/** Le pid que la commande a dit, lu sur sa sortie. */
function pidFrom(stream: NodeJS.ReadableStream | null | undefined): Promise<number> {
  let out = '';
  return new Promise<number>((resolve) =>
    stream?.on('data', (d: Buffer | string) => {
      out += String(d);
      const m = /PID (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    }),
  );
}

// Les chemins ORDONNÉS : le courtier arrête lui-même ses conteneurs (`c.p.kill()`,
// mxc-broker.ts). Sur le faux SDK, il n'y a pas de conteneur : une commande
// lancée par l'hôte lui survit quoi qu'on fasse (essayé). Seul le vrai MXC le
// prouve.
describe.runIf(process.platform === 'win32' && tier === 'base-container')(
  'a command running in a container of the real MXC ends when the sandbox stops in order (#1243, base-container tier) @cap:executer-une-commande/moteur',
  () => {
    it("the release (the broker's close, the end of its input): the broker stops the container, the command goes with it, and the broker leaves with nothing open", async () => {
      const backend = mxcBackend(undefined, 'deny-all');
      let command: ProcessWatch | undefined;
      try {
        const container = await backend.openContainer([], env());
        const proc = await container.start({
          target: { command: PID_COMMAND },
          cwd: process.env['SYSTEMROOT']!,
          env: env(),
        });
        command = await watchProcess(await pidFrom(proc.stdout));
        const logged: { code: string; fields: Record<string, unknown> }[] = [];
        await backend.release((code, fields) => logged.push({ code, fields }));
        await mustDie(command, 'the command in the container', 'the release');
        // The broker left by its rule, exit 0: not at its bound with the container open.
        expect(logged).toEqual([]);
      } finally {
        command?.kill();
        command?.release();
        await backend.release(() => undefined);
      }
    }, 120_000);

    it('the Nodal process dies outright while a command runs in a container: the command goes with it', async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const tsx = resolve(here, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const dir = mkdtempSync(join(tmpdir(), 'nodal-death-real-'));
      const script = join(dir, 'runner.mts');
      writeFileSync(
        script,
        [
          `import { mxcBackend } from ${JSON.stringify(pathToFileURL(resolve(here, '..', 'index.ts')).href)};`,
          `const env = ${JSON.stringify(env())};`,
          `const c = await mxcBackend(undefined, 'deny-all').openContainer([], env);`,
          `const p = await c.start({ target: { command: ${JSON.stringify(PID_COMMAND)} }, cwd: env.SYSTEMROOT, env });`,
          `p.stdout.on('data', (d) => process.stdout.write(String(d)));`,
          `setInterval(() => {}, 1000);`,
        ].join('\n'),
      );
      const child = spawn(process.execPath, [tsx, script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
      let errors = '';
      child.stderr?.on('data', (d: Buffer) => (errors += String(d)));
      let command: ProcessWatch | undefined;
      try {
        const pid = await Promise.race([
          pidFrom(child.stdout),
          new Promise<number>((_, reject) =>
            setTimeout(() => reject(new Error(`no command pid within 90 s: ${errors}`)), 90_000),
          ),
        ]);
        command = await watchProcess(pid);
        child.kill();
        await mustDie(command, 'the command in the container', 'the death of the Nodal process');
      } finally {
        child.kill();
        command?.kill();
        command?.release();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  },
);
