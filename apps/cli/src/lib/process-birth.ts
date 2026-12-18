// process-birth.ts — what tells one process from another that later gets its pid.
//
// A pid names a process only while it lives: once it ends, the OS gives the
// number to the next one. So a process is identified by its pid AND a mark the
// OS sets when it is CREATED and never changes afterwards. The two marks are
// compared by equality: the same process always gives the same mark, another
// process almost never does.
//
// A wall-clock time is not such a mark. `processStartedAtMs` (postgres.ts)
// derives one on Linux from the current clock minus the time since boot: when
// the clock is set, the same process seems born at another moment (review of
// #1251, pass 2). It stays what it is for the postmaster, whose own lockfile
// records a wall-clock time and can only be compared with one. Here nothing
// is derived; each system's own record is read as it is kept:
//
//   Linux    `/proc/<pid>/stat` field 22, `starttime`: clock ticks since boot,
//            counted by the kernel, untouched by a clock change; with the
//            machine's boot id (`/proc/sys/kernel/random/boot_id`), since the
//            tick count starts again at every boot.
//   Windows  the creation time the kernel stores with the process (a FILETIME,
//            100 ns since 1601, UTC), read through `Process.StartTime` and
//            turned back to that FILETIME. Stored once, at creation: setting
//            the clock does not rewrite it.
//   macOS    `p_starttime`, the instant the kernel records in the process
//            structure at fork (`ps -o lstart`), printed in UTC. Recorded once,
//            at fork: setting the clock does not rewrite it. `ps` prints it to
//            the second, so two processes given the same pid in the same
//            second would carry the same mark; pids are handed out in
//            increasing order up to 99999 before they wrap, so that does not
//            happen in practice, and it would read as "alive", the side that
//            stops rather than takes over.
//
// Null when the mark cannot be read (another platform, no permission, a
// process that ended in between): the caller never treats that as a match nor
// as a mismatch.

import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { runWindowsPowerShell } from './windows-powershell.ts';

/** The mark of `pid`, or null when this system cannot give it now. */
export async function processBirthMark(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') return linuxBirthMark(pid, readFileSync);
  if (process.platform === 'win32') return windowsBirthMark(pid);
  if (process.platform === 'darwin') return darwinBirthMark(pid);
  return null;
}

/** Linux: `linux:<boot id>:<starttime ticks>`. `read` is injectable for the tests. */
export function linuxBirthMark(
  pid: number,
  read: (path: string, encoding: 'utf-8') => string,
): string | null {
  try {
    const stat = read(`/proc/${pid}/stat`, 'utf-8');
    // Field 2 is the executable name in parentheses and may itself contain
    // spaces or parentheses; everything after the LAST ')' is unambiguous.
    // Counting from there, `starttime` (field 22) is index 19.
    const ticks = stat
      .slice(stat.lastIndexOf(')') + 2)
      .split(' ')[19]
      ?.trim();
    if (ticks === undefined || !/^\d+$/.test(ticks)) return null;
    const bootId = read('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    if (!/^[0-9a-f-]{8,}$/i.test(bootId)) return null;
    return `linux:${bootId}:${ticks}`;
  } catch {
    return null;
  }
}

async function windowsBirthMark(pid: number): Promise<string | null> {
  try {
    const { stdout, exitCode } = await runWindowsPowerShell(
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
      10_000,
    );
    if (exitCode !== 0) return null;
    return parseWindowsBirth(stdout);
  } catch {
    return null;
  }
}

/** `win32:<FILETIME>` from what PowerShell printed; null unless it is one integer. */
export function parseWindowsBirth(stdout: string): string | null {
  const line = stdout.trim();
  return /^\d{15,}$/.test(line) ? `win32:${line}` : null;
}

function darwinBirthMark(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: 10_000 },
      (err, stdout) => resolve(err ? null : parseDarwinBirth(stdout)),
    );
  });
}

/** `darwin:<lstart>` from `ps -o lstart=` in the C locale and UTC; null when empty. */
export function parseDarwinBirth(stdout: string): string | null {
  const line = stdout.trim().replace(/\s+/g, ' ');
  return /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(line)
    ? `darwin:${line}`
    : null;
}
