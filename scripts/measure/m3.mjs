// m3.mjs — THROWAWAY (measure/1217-secret-list, never merged). Measure 3 of
// #1217: can a secret file carry its own list from its creation, as an
// ordinary account, and what does a second account read meanwhile.
// One subcommand per call; run by measure3.ps1 as one account or the other.
// Prints, never fails: every error is printed with its code.
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
  constants,
} from 'node:fs';
import { join } from 'node:path';

// libuv's UV_FS_O_EXLOCK on Windows: the file is opened with share mode 0.
// Node does not expose it in fs.constants; libuv reads it from the flags.
const EXLOCK = 0x10000000;
const ICACLS = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
const WHOAMI = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');

const ms = (t) => `${(Number(process.hrtime.bigint() - t) / 1e6).toFixed(1)} ms`;
const now = () => process.hrtime.bigint();
const err = (e) => `${e.code ?? 'no code'}: ${String(e.message).split('\n')[0]}`;

function mySid() {
  const line = execFileSync(WHOAMI, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return line.trim().split(',')[1].replaceAll('"', '');
}

function icacls(args) {
  const t = now();
  try {
    const out = execFileSync(ICACLS, args, { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
    return { code: 0, took: ms(t), out: out.trim().split('\n').pop() };
  } catch (e) {
    return {
      code: e.status ?? 'none',
      took: ms(t),
      out: String(e.stdout ?? '') + String(e.stderr ?? ''),
    };
  }
}

// The two calls a secret file gets: its three entries, then no inherited one.
function protect(file, sid) {
  const a = icacls([file, '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F']);
  const b = icacls([file, '/inheritance:r']);
  return { a, b };
}

function waitFor(marker, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (existsSync(marker)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return false;
}

function tryRead(file) {
  try {
    const text = readFileSync(file, 'utf8');
    return `READ ${text.length} bytes: ${JSON.stringify(text.slice(0, 24))}`;
  } catch (e) {
    return `refused, ${err(e)}`;
  }
}

const [cmd, ...args] = process.argv.slice(2);
const log = (s) => console.log(`  [${cmd}] ${s}`);

try {
  switch (cmd) {
    case 'whoami': {
      log(`sid ${mySid()}`);
      break;
    }
    // Create a file the ordinary way: it takes what its folder hands down.
    case 'wide': {
      const [file, text] = args;
      writeFileSync(file, text ?? '');
      log(`created ${file}`);
      break;
    }
    case 'protect': {
      const [file] = args;
      const { a, b } = protect(file, mySid());
      log(`/grant:r exit ${a.code} (${a.took}) ${a.out}`);
      log(`/inheritance:r exit ${b.code} (${b.took}) ${b.out}`);
      break;
    }
    case 'write': {
      const [file, text] = args;
      writeFileSync(file, text);
      log(`wrote ${text.length} bytes into ${file}`);
      break;
    }
    // The second account's reads, one per file.
    case 'try': {
      for (const file of args) log(`${file}: ${tryRead(file)}`);
      break;
    }
    // The second account opens the file BEFORE its list is set, keeps the
    // handle, and reads through it once told to.
    case 'hold': {
      const [file, sync] = args;
      let fd;
      try {
        fd = openSync(file, 'r');
        log(`opened ${file} for reading`);
      } catch (e) {
        log(`could not open ${file}: ${err(e)}`);
      }
      writeFileSync(join(sync, 'h-opened'), 'x');
      if (!waitFor(join(sync, 'h-go'), 120)) log('no h-go within 120 s');
      if (fd !== undefined) {
        const buf = Buffer.alloc(256);
        try {
          const n = readSync(fd, buf, 0, buf.length, 0);
          log(
            `THROUGH THE HELD HANDLE: READ ${n} bytes: ${JSON.stringify(buf.toString('utf8', 0, n))}`,
          );
        } catch (e) {
          log(`through the held handle: refused, ${err(e)}`);
        }
        closeSync(fd);
      }
      log(`a fresh open now: ${tryRead(file)}`);
      break;
    }
    // The owner creates the file with share mode 0, waits, sets its list
    // while holding the handle, then writes the secret through that handle.
    case 'exclusive': {
      const [file, sync] = args;
      const sid = mySid();
      let fd;
      const t = now();
      try {
        fd = openSync(
          file,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | EXLOCK,
          0o600,
        );
        log(`created ${file} with share mode 0 (${ms(t)})`);
      } catch (e) {
        log(`openSync with the exclusive flag failed: ${err(e)}`);
      }
      writeFileSync(join(sync, 'x-created'), 'x');
      if (!waitFor(join(sync, 'x-go'), 120)) log('no x-go within 120 s');
      const { a, b } = protect(file, sid);
      log(`while holding the handle: /grant:r exit ${a.code} (${a.took}) ${a.out}`);
      log(`while holding the handle: /inheritance:r exit ${b.code} (${b.took}) ${b.out}`);
      if (fd !== undefined) {
        try {
          writeSync(fd, 'SECRET-X');
          fsyncSync(fd);
          log('wrote the secret through the held handle and fsynced');
        } catch (e) {
          log(`writing through the held handle: ${err(e)}`);
        }
        closeSync(fd);
      }
      writeFileSync(join(sync, 'x-closed'), 'x');
      break;
    }
    // Does a rename over an existing file keep the renamed file's own list,
    // and does a hard link share it.
    case 'rename': {
      const [tmp, dest, link] = args;
      const sid = mySid();
      writeFileSync(tmp, '');
      const { a, b } = protect(tmp, sid);
      log(`tmp protected: ${a.code}/${b.code}`);
      writeFileSync(tmp, 'SECRET-R');
      renameSync(tmp, dest);
      log(`renamed ${tmp} over ${dest}`);
      if (link) {
        linkSync(dest, link);
        log(`hard link ${link} -> ${dest}`);
      }
      break;
    }
    // What a secret write costs: the whole sequence, n times, against the
    // same sequence without a list.
    case 'cost': {
      const [dir, nText] = args;
      const n = Number(nText);
      const sid = mySid();
      const plain = [];
      const full = [];
      const parts = { open: [], grant: [], cut: [], write: [], rename: [] };
      for (let i = 0; i < n; i += 1) {
        let t = now();
        const p = join(dir, `plain-${i}.tmp`);
        writeFileSync(p, `{"secret":${i}}`);
        renameSync(p, join(dir, 'plain.json'));
        plain.push(Number(now() - t) / 1e6);

        t = now();
        const tmp = join(dir, `full-${i}.tmp`);
        let s = now();
        const fd = openSync(
          tmp,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | EXLOCK,
          0o600,
        );
        parts.open.push(Number(now() - s) / 1e6);
        s = now();
        icacls([tmp, '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F']);
        parts.grant.push(Number(now() - s) / 1e6);
        s = now();
        icacls([tmp, '/inheritance:r']);
        parts.cut.push(Number(now() - s) / 1e6);
        s = now();
        writeSync(fd, `{"secret":${i}}`);
        fsyncSync(fd);
        closeSync(fd);
        parts.write.push(Number(now() - s) / 1e6);
        s = now();
        renameSync(tmp, join(dir, 'full.json'));
        parts.rename.push(Number(now() - s) / 1e6);
        full.push(Number(now() - t) / 1e6);
      }
      const stat = (xs) => {
        const v = [...xs].sort((x, y) => x - y);
        return `median ${v[Math.floor(v.length / 2)].toFixed(1)} ms, max ${v[v.length - 1].toFixed(1)} ms`;
      };
      log(`${n} writes without a list: ${stat(plain)}`);
      log(`${n} writes with their own list: ${stat(full)}`);
      for (const [k, v] of Object.entries(parts)) log(`  of which ${k}: ${stat(v)}`);
      break;
    }
    // An existing file, corrected in place: the two calls, or /reset first.
    case 'inplace': {
      const [file, withReset] = args;
      const sid = mySid();
      if (withReset === 'reset') {
        const r = icacls([file, '/reset']);
        log(`/reset exit ${r.code} (${r.took}) ${r.out}`);
      }
      const { a, b } = protect(file, sid);
      log(`/grant:r exit ${a.code} (${a.took}) ${a.out}`);
      log(`/inheritance:r exit ${b.code} (${b.took}) ${b.out}`);
      break;
    }
    case 'remove': {
      for (const file of args) rmSync(file, { force: true });
      break;
    }
    default:
      log(`unknown subcommand ${cmd}`);
  }
} catch (e) {
  log(`ERROR ${err(e)}`);
}
