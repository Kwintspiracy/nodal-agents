// console-close-measure-windows.test.ts — MEASUREMENT, branch
// measure/1263-console-close-2 only, never merged (#1263).
//
// R7: what ends a foreground `up` 10 to 31 ms after its console is closed,
// and what is left running (run 50451073461 saw the end, not its cause).
// Two trials, each two closes of the real foreground `up` (full stack, built
// web), on one install, `hold` (NODAL_MEASURE_HOLD=1: up beats from the
// signal on and never exits) and `normal`. Each row says:
//   (a) up's exit code and signal, as the wrapper saw them (its status file is
//       copied into the artifact);
//   (b) up's own last words: `exit <code>` from process.on('exit'), and
//       `uncaught ...` from 'uncaughtExceptionMonitor' (instrumentation of
//       up.ts on this branch);
//   (c) how long Windows lets a process that holds the close live: the
//       wrapper beats every 20 ms from its own event on, and no longer exits
//       with up; it leaves on its own 15 s after up's exit, and says so;
//   (e) 15 s after up ended: the database's pid (postmaster.pid) and whether
//       it runs, and whether the runner and the web recorded by up run.
//
// The trials run through `measureTrials`, which never lets one escape: each
// trial is caught and its row says the error; two failed trials in a row, or
// the deadline, stop the trials and the summary says which; the summary is
// written in a `finally`, whatever happened. `measureTrials` is proven here
// without any console (the second describe, which runs everywhere). The
// measurement itself asserts at the end that it is complete: an incomplete
// one fails its step, which the workflow lets pass (continue-on-error), and
// says so in the summary and the step's output.

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { isPidRunning, livePostmasterPid, stopCluster } from '../lib/postgres.ts';
import { ON_WINDOWS, OPENS_WINDOWS_ALLOWED } from './console-probe.ts';
import {
  cliDir,
  closeConsoleOf,
  freshInstall,
  sleep,
  upInAConsole,
  within,
} from './foreground-up.ts';

const TRIALS = 2;
const MODES = ['hold', 'normal'] as const;
type Mode = (typeof MODES)[number];
// No trial starts after 45 min; one trial takes at most 12 (start 8, close 2,
// clean-up 2): the test's own bound, 65 min, stays under the step's 70.
const MEASURE_DEADLINE_MS = 45 * 60_000;
const TEST_TIMEOUT_MS = 65 * 60_000;
const OUT = process.env['NODAL_MEASURE_OUT'] ?? join(cliDir, 'console-close-measure');

export type Row = { trial: number; mode: Mode; error?: string } & Record<string, unknown>;
export interface MeasureOutcome {
  rows: Row[];
  stoppedBy: 'complete' | 'two failures in a row' | 'deadline' | 'thrown';
}

/**
 * Runs `runOne` for every trial and mode, and never throws for one of them:
 * its row then carries the error. Stops after two failed trials in a row or
 * once `deadline` has passed. `summarise` is called once, in a `finally`,
 * with every row and the reason the trials stopped.
 */
export async function measureTrials(opts: {
  trials: number;
  runOne: (trial: number, mode: Mode) => Promise<Record<string, unknown>>;
  record: (row: Row) => void;
  summarise: (outcome: MeasureOutcome) => void;
  deadline: number;
  now?: () => number;
}): Promise<MeasureOutcome> {
  const now = opts.now ?? Date.now;
  const outcome: MeasureOutcome = { rows: [], stoppedBy: 'thrown' };
  let failedInARow = 0;
  try {
    trials: for (let trial = 1; trial <= opts.trials; trial++) {
      for (const mode of MODES) {
        if (now() >= opts.deadline) {
          outcome.stoppedBy = 'deadline';
          break trials;
        }
        let row: Row;
        try {
          row = { trial, mode, ...(await opts.runOne(trial, mode)) };
          failedInARow = 0;
        } catch (e) {
          row = { trial, mode, error: e instanceof Error ? e.message : String(e) };
          failedInARow++;
        }
        outcome.rows.push(row);
        opts.record(row);
        if (failedInARow >= 2) {
          outcome.stoppedBy = 'two failures in a row';
          break trials;
        }
      }
    }
    if (outcome.stoppedBy === 'thrown') outcome.stoppedBy = 'complete';
  } finally {
    opts.summarise(outcome);
  }
  return outcome;
}

type Marks = Array<{ at: number; what: string }>;
const marksOf = (file: string): Marks =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => {
          const [at, ...what] = l.split(' ');
          return { at: Number(at), what: what.join(' ') };
        })
    : [];
const readJson = (file: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
};
const first = (m: Marks, prefix: string): number | undefined =>
  m.find((x) => x.what.startsWith(prefix))?.at;

function summaryOf(outcome: MeasureOutcome): Record<string, unknown> {
  const pick = (k: string): unknown[] => outcome.rows.map((r) => r[k]);
  return {
    stoppedBy: outcome.stoppedBy,
    rows: outcome.rows.length,
    failedRows: outcome.rows.filter((r) => r.error !== undefined).length,
    modes: pick('mode'),
    upExit: pick('upExit'),
    upLastWords: pick('upLastWords'),
    upEndedAfterPostMs: pick('upEndedAfterPostMs'),
    wrapperLivedAfterPostMs: pick('wrapperLivedAfterPostMs'),
    wrapperLeftByItself: pick('wrapperLeftByItself'),
    after15s: pick('after15s'),
  };
}

describe.runIf(OPENS_WINDOWS_ALLOWED && ON_WINDOWS)(
  'MEASUREMENT: console close of a foreground up (#1263)',
  () => {
    it(
      `${TRIALS} trials, hold and normal`,
      async () => {
        mkdirSync(OUT, { recursive: true });
        const install = freshInstall();
        const runOne = async (trial: number, mode: Mode): Promise<Record<string, unknown>> => {
          const marks = join(OUT, `trial-${trial}-${mode}.marks`);
          writeFileSync(marks, '');
          install.env['NODAL_MEASURE_CONSOLE_CLOSE'] = marks;
          if (mode === 'hold') install.env['NODAL_MEASURE_HOLD'] = '1';
          else delete install.env['NODAL_MEASURE_HOLD'];
          const wrapperMarks = join(OUT, `trial-${trial}-${mode}.wrapper.marks`);
          writeFileSync(wrapperMarks, '');
          let fg: Awaited<ReturnType<typeof upInAConsole>> | undefined;
          try {
            fg = await upInAConsole(install, 480_000, { marks: wrapperMarks });
            const recorded = readJson(join(install.home, 'pids', 'processes.json'));
            const services = {
              runner: typeof recorded?.['runner'] === 'number' ? recorded['runner'] : null,
              web: typeof recorded?.['web'] === 'number' ? recorded['web'] : null,
            };
            const posted = await closeConsoleOf(fg.wrapperPid);
            const ended = await within(120_000, () => !fg!.up.alive());
            const endedAt = Date.now();
            // (e), and the wrapper's 15 s.
            await sleep(17_000);
            const pgPid = livePostmasterPid(install.dataDir);
            const after15s = {
              msAfterUpEnded: Date.now() - endedAt,
              postgresPid: pgPid,
              postgresRunning: pgPid !== null && isPidRunning(pgPid),
              runner: services.runner === null ? null : isPidRunning(services.runner),
              web: services.web === null ? null : isPidRunning(services.web),
            };
            copyFileSync(fg.status, join(OUT, `trial-${trial}-${mode}.status`));
            const statusText = readFileSync(fg.status, 'utf8');
            const m = marksOf(marks);
            const w = marksOf(wrapperMarks);
            const exitAt = /UP_EXIT_AT (\d+)/.exec(statusText)?.[1];
            const wrapperLast = w.length > 0 ? w[w.length - 1]!.at : undefined;
            return {
              posted,
              upEvent: first(m, 'event'),
              upLastWords: m
                .filter((x) => /^(exit|uncaught|event|shutdown)/.test(x.what))
                .map((x) => `${x.at - posted} ${x.what}`),
              upExit: /UP_EXIT (.*)/.exec(statusText)?.[1] ?? null,
              upEndedAfterPostMs: exitAt === undefined ? null : Number(exitAt) - posted,
              upEndedWithin120s: ended,
              wrapperEventAfterPostMs: (first(w, 'event') ?? Number.NaN) - posted,
              wrapperLivedAfterPostMs: wrapperLast === undefined ? null : wrapperLast - posted,
              wrapperLeftByItself: w.some((x) => x.what === 'wrapper-exit'),
              services,
              after15s,
            };
          } finally {
            fg?.up.release();
            // Back to a clean install for the next close: what hold left behind.
            await execa(process.execPath, ['--import', 'tsx', 'src/index.ts', 'down'], {
              cwd: cliDir,
              env: install.env,
              extendEnv: false,
              reject: false,
              timeout: 120_000,
            });
            if (livePostmasterPid(install.dataDir) !== null) {
              await stopCluster(install.dataDir, 60_000);
            }
          }
        };
        const outcome = await measureTrials({
          trials: TRIALS,
          runOne,
          deadline: Date.now() + MEASURE_DEADLINE_MS,
          record: (row) => {
            appendFileSync(join(OUT, 'rows.jsonl'), `${JSON.stringify(row)}\n`);
            console.log(`MEASURE ${JSON.stringify(row)}`);
          },
          summarise: (o) => {
            const summary = summaryOf(o);
            writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
            console.log(`MEASURE_SUMMARY ${JSON.stringify(summary)}`);
          },
        });
        // Complete or not, the numbers are written above. Incomplete fails the
        // step (the workflow lets it pass) and the summary says why.
        expect(
          { stoppedBy: outcome.stoppedBy, failed: outcome.rows.filter((r) => r.error) },
          JSON.stringify(outcome.rows),
        ).toEqual({ stoppedBy: 'complete', failed: [] });
      },
      TEST_TIMEOUT_MS,
    );
  },
);

describe('measureTrials: no trial escapes, the summary is always written (no console)', () => {
  const run = async (
    runOne: (trial: number, mode: Mode) => Promise<Record<string, unknown>>,
    opts: {
      trials?: number;
      deadline?: number;
      now?: () => number;
      record?: (r: Row) => void;
    } = {},
  ): Promise<{
    outcome?: MeasureOutcome;
    error?: unknown;
    recorded: Row[];
    summaries: MeasureOutcome[];
  }> => {
    const recorded: Row[] = [];
    const summaries: MeasureOutcome[] = [];
    try {
      const outcome = await measureTrials({
        trials: opts.trials ?? 3,
        runOne,
        deadline: opts.deadline ?? Number.POSITIVE_INFINITY,
        now: opts.now,
        record: opts.record ?? ((r) => recorded.push(r)),
        summarise: (o) => summaries.push(structuredClone(o)),
      });
      return { outcome, recorded, summaries };
    } catch (error) {
      return { error, recorded, summaries };
    }
  };

  it('a trial that throws is a row with its error, and the next trials run', async () => {
    const r = await run(async (trial, mode) => {
      if (trial === 1 && mode === 'hold')
        throw new Error('the console of 4300 could not be closed');
      return { event: trial };
    });
    expect(r.error).toBeUndefined();
    expect(r.recorded).toEqual([
      { trial: 1, mode: 'hold', error: 'the console of 4300 could not be closed' },
      { trial: 1, mode: 'normal', event: 1 },
      { trial: 2, mode: 'hold', event: 2 },
      { trial: 2, mode: 'normal', event: 2 },
      { trial: 3, mode: 'hold', event: 3 },
      { trial: 3, mode: 'normal', event: 3 },
    ]);
    expect(r.summaries).toEqual([{ rows: r.recorded, stoppedBy: 'complete' }]);
  });

  it('two failed trials in a row stop the trials, and the summary says so', async () => {
    const r = await run(async (trial) => {
      if (trial >= 2) throw new Error(`start ${trial} failed`);
      return { event: trial };
    });
    expect(r.recorded.map((x) => [x.trial, x.mode, x.error ?? 'ok'])).toEqual([
      [1, 'hold', 'ok'],
      [1, 'normal', 'ok'],
      [2, 'hold', 'start 2 failed'],
      [2, 'normal', 'start 2 failed'],
    ]);
    expect(r.summaries.map((s) => s.stoppedBy)).toEqual(['two failures in a row']);
  });

  it('no trial starts after the deadline, and the summary says so', async () => {
    let t = 0;
    const r = await run(async () => ({ ok: true }), { deadline: 3, now: () => t++ });
    expect(r.recorded).toHaveLength(3);
    expect(r.summaries.map((s) => [s.stoppedBy, s.rows.length])).toEqual([['deadline', 3]]);
  });

  it('the summary is written even when writing a row throws', async () => {
    const r = await run(async () => ({ ok: true }), {
      record: () => {
        throw new Error('disk full');
      },
    });
    expect((r.error as Error).message).toBe('disk full');
    expect(r.summaries.map((s) => [s.stoppedBy, s.rows.length])).toEqual([['thrown', 1]]);
  });
});
