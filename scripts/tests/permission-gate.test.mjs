// permission-gate.test.mjs — what each launch of the permission gate finds at
// the paths it writes (#1217).
//
// A launcher cut while Node loads, before its first line, never touches the
// file run-recording-exit.mjs writes, and a vitest killed the same way never
// writes its report: what an earlier launch left at the same paths would then
// be read as this one's, and a `0` with a green report would make the check
// green without this launch. Each launch removes them first; one that cannot
// be removed stops that package's launch, loud.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { freshRunOutputs, exitOf, PERMISSION_GATE, reportOf } from '../permission-gate.mjs';

const made = [];
function reportsDir() {
  const dir = mkdtempSync(join(tmpdir(), 'nodal-gate-'));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the permission gate, before each launch', () => {
  it('removes what an earlier launch left for that package, and only that', () => {
    const reports = reportsDir();
    for (const { dir } of PERMISSION_GATE) {
      writeFileSync(reportOf(reports, dir), '{"success":true,"testResults":[]}');
      writeFileSync(exitOf(reports, dir), '0\n');
    }
    const [first, ...others] = PERMISSION_GATE.map(({ dir }) => dir);
    freshRunOutputs(reports, first);
    const left = readdirSync(reports).sort();
    expect(left).toEqual(
      others
        .flatMap((dir) => [reportOf(reports, dir), exitOf(reports, dir)])
        .map((p) => p.slice(reports.length + 1))
        .sort(),
    );
  });

  it('has nothing to do on a first launch, and gives the two paths the launch writes', () => {
    const reports = reportsDir();
    const { dir } = PERMISSION_GATE[0];
    expect(freshRunOutputs(reports, dir)).toEqual({
      report: reportOf(reports, dir),
      exit: exitOf(reports, dir),
    });
    expect(readdirSync(reports)).toEqual([]);
  });

  it('throws, naming the path, when what is there cannot be removed', () => {
    const reports = reportsDir();
    const { dir } = PERMISSION_GATE[0];
    // A folder where the exit file goes: rmSync without `recursive` refuses it.
    mkdirSync(exitOf(reports, dir));
    writeFileSync(join(exitOf(reports, dir), 'x'), '0\n');
    expect(() => freshRunOutputs(reports, dir)).toThrow(exitOf(reports, dir));
  });
});
