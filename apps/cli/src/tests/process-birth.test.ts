// process-birth.test.ts — the mark the OS gives a process at its creation.
//
// Read from each system's own record, never derived from the wall clock
// (review of #1251, pass 2). The parsers are proven on every platform; the
// real reading is proven on the platform the suite runs on, with real
// processes: the same process always gives the same mark, another process
// gives another one.

import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import {
  linuxBirthMark,
  parseDarwinBirth,
  parseWindowsBirth,
  processBirthMark,
} from '../lib/process-birth.ts';

const BOOT = '0b1e2c3d-4e5f-6071-8293-a4b5c6d7e8f9';

function procFiles(stat: string, boot = BOOT) {
  return (path: string): string => {
    if (path === '/proc/4242/stat') return stat;
    if (path === '/proc/sys/kernel/random/boot_id') return `${boot}\n`;
    throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
  };
}

// The fields after the executable name, `starttime` being the 20th of them.
const after = (starttime: string) =>
  `S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${starttime} 1000 100 ` +
  '18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0';

describe('the birth mark of a process @cap:installer-et-demarrer/moteur', () => {
  it('Linux: boot id and starttime ticks, as the kernel keeps them, whatever the name holds', () => {
    expect(linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`))).toBe(
      `linux:${BOOT}:987654`,
    );
    // A name with spaces and parentheses does not shift the fields.
    expect(linuxBirthMark(4242, procFiles(`4242 (a) b (c) ${after('987654')}`))).toBe(
      `linux:${BOOT}:987654`,
    );
    // Another boot: another mark, for the same tick count.
    expect(
      linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`, BOOT.replace('0b', 'ff'))),
    ).not.toBe(`linux:${BOOT}:987654`);
  });

  it('Linux: nothing readable gives null, never a guess', () => {
    expect(linuxBirthMark(4242, procFiles('4242 (node) S 1'))).toBeNull();
    expect(linuxBirthMark(4242, procFiles(`4242 (node) ${after('x1')}`))).toBeNull();
    expect(linuxBirthMark(4242, procFiles(`4242 (node) ${after('987654')}`, ''))).toBeNull();
    expect(linuxBirthMark(9999, procFiles(`4242 (node) ${after('987654')}`))).toBeNull();
  });

  it('Windows: one FILETIME integer, or null', () => {
    expect(parseWindowsBirth('134420637718409760\r\n')).toBe('win32:134420637718409760');
    expect(parseWindowsBirth('')).toBeNull();
    expect(parseWindowsBirth('Get-Process : Cannot find a process')).toBeNull();
    expect(parseWindowsBirth('12/18/2026 10:32:01')).toBeNull();
  });

  it('macOS: the `lstart` line in the C locale and UTC, or null', () => {
    expect(parseDarwinBirth('Fri Dec 18 10:32:01 2026\n')).toBe('darwin:Fri Dec 18 10:32:01 2026');
    expect(parseDarwinBirth('Fri Dec  8 10:32:01 2026\n')).toBe('darwin:Fri Dec 8 10:32:01 2026');
    expect(parseDarwinBirth('')).toBeNull();
    expect(parseDarwinBirth('ps: illegal option')).toBeNull();
  });

  it.skipIf(!['linux', 'win32', 'darwin'].includes(process.platform))(
    'on this system: the same process always gives the same mark, another process another one',
    async () => {
      const mine = await processBirthMark(process.pid);
      expect(mine).not.toBeNull();
      expect(await processBirthMark(process.pid)).toBe(mine);

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      try {
        // Born after this process, in another second at least on macOS.
        await new Promise((r) => setTimeout(r, 1_100));
        const theirs = await processBirthMark(child.pid!);
        expect(theirs).not.toBeNull();
        expect(theirs).not.toBe(mine);
        expect(await processBirthMark(child.pid!)).toBe(theirs);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
      // Ended: no mark any more.
      expect(await processBirthMark(child.pid!)).toBeNull();
    },
    60_000,
  );
});
