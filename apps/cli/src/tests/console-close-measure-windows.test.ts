// console-close-measure-windows.test.ts — MEASUREMENT, branch
// measure/1263-console-close only, never merged (#1263).
//
// How long does Windows leave a foreground `up` once its console is closed,
// and how long does `up` need after the database's stop returns? The bound
// `CONSOLE_CLOSE_STOP_BUDGET_MS` (stop-signals.ts) is set from these numbers:
//   deadline = event + (minimum cut − 2 × the longest "after").
//
// Ten trials, each two closes of the real foreground `up` (full stack, built
// web), on one install:
//   · hold: `up` (NODAL_MEASURE_HOLD=1) beats every 20 ms from the signal on
//     and never exits; the last beat is the cut, i.e. when Windows ended it;
//   · normal: the ordinary shutdown; "after" is from the stop's return to the
//     exit the wrapper sees, and the stop's own duration is noted too.
// The marks are written by the instrumentation of up.ts on this branch
// (NODAL_MEASURE_CONSOLE_CLOSE=<file>). The run ends green once the ten
// trials are complete; the numbers are in the step's output and the artifact.
// A trial that fails is a row with its error, never a throw: a start that
// fails stops the trials (MEASURE_INCOMPLETE in the log), the summary is
// written whatever happened, and the workflow runs every step with
// continue-on-error, so the run is green and its last step prints each outcome.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { livePostmasterPid, stopCluster } from '../lib/postgres.ts';
import { ON_WINDOWS, OPENS_WINDOWS_ALLOWED } from './console-probe.ts';
import {
  cliDir,
  closeConsoleOf,
  freshInstall,
  sleep,
  upInAConsole,
  within,
} from './foreground-up.ts';

const TRIALS = 10;
const OUT = process.env['NODAL_MEASURE_OUT'] ?? join(cliDir, 'console-close-measure');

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
const first = (m: Marks, prefix: string): number | undefined =>
  m.find((x) => x.what.startsWith(prefix))?.at;
const last = (m: Marks, prefix: string): number | undefined =>
  [...m].reverse().find((x) => x.what.startsWith(prefix))?.at;

describe.runIf(OPENS_WINDOWS_ALLOWED && ON_WINDOWS)(
  'MEASUREMENT: console close of a foreground up (#1263)',
  () => {
    it(`${TRIALS} trials, hold and normal`, async () => {
      mkdirSync(OUT, { recursive: true });
      const install = freshInstall();
      const rows: Array<Record<string, number | string | undefined>> = [];
      trials: for (let trial = 1; trial <= TRIALS; trial++) {
        for (const mode of ['hold', 'normal'] as const) {
          const marks = join(OUT, `trial-${trial}-${mode}.marks`);
          writeFileSync(marks, '');
          install.env['NODAL_MEASURE_CONSOLE_CLOSE'] = marks;
          if (mode === 'hold') install.env['NODAL_MEASURE_HOLD'] = '1';
          else delete install.env['NODAL_MEASURE_HOLD'];
          let fg: Awaited<ReturnType<typeof upInAConsole>>;
          try {
            fg = await upInAConsole(install);
          } catch (e) {
            // No up to close: nothing else can be measured on this install. Said
            // in the log and the summary, and the trials stop here.
            const row = {
              trial,
              mode,
              error: e instanceof Error ? e.message : String(e),
            };
            rows.push(row);
            appendFileSync(join(OUT, 'rows.jsonl'), `${JSON.stringify(row)}\n`);
            console.log(`MEASURE_INCOMPLETE ${JSON.stringify(row)}`);
            break trials;
          }
          const posted = await closeConsoleOf(fg.wrapperPid);
          let closeError: string | undefined;
          try {
            await within(120_000, () => !fg.up.alive());
          } catch (e) {
            closeError = e instanceof Error ? e.message : String(e);
          }
          await sleep(1_000);
          const m = marksOf(marks);
          const exit = /UP_EXIT_AT (\d+)/.exec(readFileSync(fg.status, 'utf8'))?.[1];
          const event = first(m, 'event');
          const row = {
            trial,
            mode,
            posted,
            event,
            stopCall: first(m, 'stop-call'),
            stopReturn: first(m, 'stop-return'),
            stopState: m.find((x) => x.what.startsWith('stop-return'))?.what,
            cause: m.find((x) => x.what.startsWith('shutdown'))?.what,
            lastBeat: last(m, 'beat'),
            exitSeen: exit === undefined ? undefined : Number(exit),
            upAliveAfter: String(fg.up.alive()),
            error: closeError,
          };
          rows.push(row);
          appendFileSync(join(OUT, 'rows.jsonl'), `${JSON.stringify(row)}\n`);
          console.log(`MEASURE ${JSON.stringify(row)}`);
          fg.up.release();
          // Back to a clean install for the next close: what hold left behind.
          await execa(process.execPath, ['--import', 'tsx', 'src/index.ts', 'down'], {
            cwd: cliDir,
            env: install.env,
            extendEnv: false,
            reject: false,
            timeout: 120_000,
          });
          if (livePostmasterPid(install.dataDir) !== null)
            await stopCluster(install.dataDir, 60_000);
        }
      }
      const hold = rows.filter((r) => r.mode === 'hold');
      const normal = rows.filter((r) => r.mode === 'normal');
      const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);
      const cuts = hold.map((r) => num(r.lastBeat) - num(r.event));
      const afters = normal.map((r) => num(r.exitSeen) - num(r.stopReturn));
      const stops = normal.map((r) => num(r.stopReturn) - num(r.stopCall));
      const toStop = normal.map((r) => num(r.stopCall) - num(r.event));
      const finite = (xs: number[]): number[] => xs.filter(Number.isFinite);
      const summary = {
        cutsMs: cuts,
        aftersMs: afters,
        stopDurationsMs: stops,
        eventToStopCallMs: toStop,
        normalExitsSeen: finite(afters).length,
        minimumCutMs: Math.min(...finite(cuts)),
        longestAfterMs: Math.max(...finite(afters)),
        boundMs: Math.min(...finite(cuts)) - 2 * Math.max(...finite(afters)),
      };
      writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
      console.log(`MEASURE_SUMMARY ${JSON.stringify(summary)}`);
      // Complete: every close was delivered and seen by up, and every hold gave
      // its cut. A normal close that Windows cut before up exited is a RESULT
      // (no "after" for it), said in the summary, not a failed measurement.
      expect(
        rows.every((r) => Number.isFinite(num(r.event))),
        JSON.stringify(rows),
      ).toBe(true);
      expect(cuts.every(Number.isFinite), JSON.stringify(rows)).toBe(true);
    }, 3_300_000);
  },
);
