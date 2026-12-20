// process-table.test.ts — les processus qui portent un fragment, lus dans la
// VRAIE table du système, et l'attente bornée qu'il n'y en ait plus (#1267).
//
// Ce qu'il faut prouver, sur de vrais processus marqués :
//   - un processus vivant qui porte le marqueur est lu, avec SON pid ;
//   - l'attente rend la main dès qu'il est mort, et la table ne le lit plus ;
//   - un processus qui survit fait échouer l'attente en le NOMMANT ;
//   - une table qui ne répond pas n'est jamais lue « plus aucun processus ».
//
// Mutations vérifiées (annulées ensuite) :
//   - une lecture en échec qui rend la main comme une table vide (`return`
//     dans le `catch`) → « a table that never answers », « survivors then
//     silence » et « silence then an answer of none » rouges ;
//   - l'attente qui rend la main sur la première lecture, survivants compris
//     → « a process that survives » et « survivors then silence » rouges.

import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  PROCESS_TABLE_UNREADABLE,
  PROCESSES_SURVIVED,
  mustLeaveNoProcess,
  processesCarrying,
  type CarryingProcess,
} from '../process-table';

const started: ChildProcess[] = [];

/** Un processus Node qui tourne jusqu'à ce qu'on l'arrête, `marker` dans sa ligne de commande. */
async function marked(marker: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', marker], {
    stdio: 'ignore',
    windowsHide: true,
  });
  started.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  return child;
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill('SIGKILL');
    await exited(child);
  }
});

describe('processesCarrying: the real process table', () => {
  it('reads a live process that carries the marker, with its own pid', async () => {
    const marker = `nodal-process-table-${randomUUID()}`;
    const child = await marked(marker);
    const found = await processesCarrying(marker);
    expect(found.map((p) => p.pid)).toEqual([child.pid]);
    expect(found[0]?.commandLine).toContain(marker);
  });

  it('refuses an empty fragment: it would name every process', async () => {
    await expect(processesCarrying('')).rejects.toThrow(/empty fragment/);
  });
});

describe('mustLeaveNoProcess: the bounded wait for no process', () => {
  it('returns once the process is dead, and the table no longer lists it', async () => {
    const marker = `nodal-process-table-${randomUUID()}`;
    const child = await marked(marker);
    child.kill('SIGKILL');
    await mustLeaveNoProcess(marker, 'the marked process', 'it was killed', 10_000);
    expect(await processesCarrying(marker)).toEqual([]);
  });

  it('a process that survives fails the wait, named by its pid and command line', async () => {
    const marker = `nodal-process-table-${randomUUID()}`;
    const child = await marked(marker);
    const err = (await mustLeaveNoProcess(
      marker,
      'the marked process',
      'the test let it run',
      1_500,
    ).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(
      new RegExp(
        `^${PROCESSES_SURVIVED}: the marked process still ran \\d+ ms after the test let it run: pid ${String(child.pid)} \\(`,
      ),
    );
    expect(err.message).toContain(marker);
  });

  it('a table that never answers is never read as empty', async () => {
    let reads = 0;
    const silent = (): Promise<CarryingProcess[]> => {
      reads += 1;
      return Promise.reject(new Error(`${PROCESS_TABLE_UNREADABLE}: did not answer`));
    };
    const err = (await mustLeaveNoProcess('x', 'the tree', 'the stop', 600, silent).catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(
      new RegExp(
        `^${PROCESS_TABLE_UNREADABLE}: whether the tree still ran \\d+ ms after the stop is unknown`,
      ),
    );
    expect(reads).toBeGreaterThan(1);
  });

  it('survivors then silence: still a failure, with the last ones seen', async () => {
    let reads = 0;
    const read = (): Promise<CarryingProcess[]> => {
      reads += 1;
      return reads === 1
        ? Promise.resolve([{ pid: 4242, commandLine: 'chrome --user-data-dir=P' }])
        : Promise.reject(new Error(`${PROCESS_TABLE_UNREADABLE}: did not answer`));
    };
    const err = (await mustLeaveNoProcess('P', 'the tree', 'the stop', 600, read).catch(
      (e: unknown) => e,
    )) as Error;
    expect(err.message).toMatch(new RegExp(`^${PROCESS_TABLE_UNREADABLE}:`));
    expect(err.message).toContain('last seen alive: pid 4242 (chrome --user-data-dir=P)');
  });

  it('silence then an answer of none: only that answer ends the wait', async () => {
    let reads = 0;
    const read = (): Promise<CarryingProcess[]> => {
      reads += 1;
      return reads < 3
        ? Promise.reject(new Error(`${PROCESS_TABLE_UNREADABLE}: did not answer`))
        : Promise.resolve([]);
    };
    await mustLeaveNoProcess('P', 'the tree', 'the stop', 5_000, read);
    expect(reads).toBe(3);
  });
});
