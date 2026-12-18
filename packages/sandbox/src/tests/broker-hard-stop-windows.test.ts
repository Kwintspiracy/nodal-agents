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
import { realMxc } from './mxc-tier';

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
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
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

describe.runIf(realMxc)(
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
describe.runIf(realMxc)(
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
        windowsHide: true,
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

/**
 * Un module préchargé dans le COURTIER (`NODE_OPTIONS`, `--import`) qui rend
 * l'arrêt d'un conteneur sans effet : `MxcProcess.prototype.kill`, celui du
 * SDK que le courtier charge (même fichier, donc même module), ne fait plus
 * rien. Le code du courtier n'est pas touché. Le courtier est lancé par
 * l'ouverture, plus tard : le module est nommé dans l'environnement de ce
 * processus de `set` à `restore`, et seul le courtier lancé entre les deux en
 * hérite (le conteneur reçoit l'environnement que Nodal lui nomme, sans lui).
 */
function killIgnoredInBroker(): { set: () => void; restore: () => void; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-kill-ignored-'));
  const preload = join(dir, 'kill-ignored.mjs');
  writeFileSync(
    preload,
    [
      `import { createRequire } from 'node:module';`,
      `import { pathToFileURL } from 'node:url';`,
      // The broker resolves the SDK from argv[2], the same way (mxc-broker.ts).
      `const v1 = await import(pathToFileURL(createRequire(process.argv[2]).resolve('@microsoft/mxc-sdk/v1')).href);`,
      `v1.MxcProcess.prototype.kill = function () {};`,
      '',
    ].join('\n'),
  );
  const before = process.env['NODE_OPTIONS'];
  const restore = (): void => {
    if (before === undefined) delete process.env['NODE_OPTIONS'];
    else process.env['NODE_OPTIONS'] = before;
  };
  return {
    set: () => {
      process.env['NODE_OPTIONS'] =
        `${before ?? ''} --import=${pathToFileURL(preload).href}`.trim();
    },
    restore,
    cleanup: () => {
      restore();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Le courtier qui atteint sa BORNE avec un hôte qu'il n'a pas pu arrêter. Sa
// sortie ne s'achève pas (les lectures bloquantes de MXC) : la relâche l'arrête
// par sa POIGNÉE, la même mort que le premier test de ce fichier. Ce test ne
// prouve donc pas une troisième façon de mourir (mxc-broker.ts,
// `BROKER_STOP_GRACE_MS`) : il prouve ce cas de bout en bout, l'hôte nommé, dit
// une fois, et parti avec le courtier. Il EXIGE la fin par la poignée : s'il
// rougit sur un courtier sorti de lui-même à sa borne (code 3, sans
// `SANDBOX_BROKER_STOPPED`), c'est la troisième fin, jamais observée. Dans ce
// cas, `close()` ne fait rien à cet hôte que le nommer
// (`SANDBOX_BROKER_LEFT_OPEN`) ; ce qui l'arrêterait est ce qui l'arrête
// quand le courtier est tué, mesuré par le premier test de ce fichier : la
// fin de son entrée, qui vient du courtier, ou l'objet de travail de libuv,
// non départagés (voir l'en-tête).
describe.runIf(realMxc)(
  'a broker of the real MXC that reaches its bound with a container it could not stop (#1243, base-container tier) @cap:executer-une-commande/moteur',
  () => {
    it('it names the host, the release says so once, and the host does not outlive the release', async () => {
      const backend = mxcBackend(undefined, 'deny-all');
      const preload = killIgnoredInBroker();
      const watches: ProcessWatch[] = [];
      try {
        // The broker is spawned by the opening, asynchronously: the module
        // stays named until it exists.
        preload.set();
        const opening = backend.openContainer([], env());
        opening.catch(() => undefined);
        let broker: ProcessWatch;
        try {
          broker = await watchProcess((await ourBroker(60_000)).ProcessId);
        } finally {
          preload.restore();
        }
        watches.push(broker);
        await opening;
        const hosts = await hostsOf(broker.pid);
        expect(hosts).toHaveLength(1);
        const host = await watchProcess(hosts[0]!);
        watches.push(host);

        const logged: { code: string; fields: Record<string, unknown> }[] = [];
        await backend.release((code, fields) => logged.push({ code, fields }));
        expect(logged.map((l) => l.code)).toEqual(['SANDBOX_RELEASE_FAILED']);
        const remaining = logged[0]!.fields['remaining'] as string[];
        expect(remaining).toHaveLength(1);
        // Named, with the host's pid, by the broker at its bound; then the
        // runner stopped it through its handle at its grace, and says so.
        expect(remaining[0]).toMatch(
          new RegExp(
            `^the sandbox broker: SANDBOX_BROKER_STOPPED: the sandbox broker did not leave within its 4 s grace and was stopped through its handle; it had said: SANDBOX_BROKER_LEFT_OPEN: the sandbox broker reached its 3 s bound with container host\\(s\\) still running \\(pid ${String(host.pid)}\\)$`,
          ),
        );
        await mustDie(broker, 'the broker', 'its bound');
        await mustDie(
          host,
          'the container host its broker could not stop',
          'the end of its broker',
        );
      } finally {
        for (const w of watches) {
          w.kill();
          w.release();
        }
        await backend.release(() => undefined);
        preload.cleanup();
      }
    }, 120_000);
  },
);
