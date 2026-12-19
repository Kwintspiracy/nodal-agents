// exit-after-writes.ts — exit once standard output and standard error have
// taken what was written to them.
//
// Writes to a pipe are asynchronous on POSIX, and writes to a terminal are
// asynchronous on Windows: a `process.exit()` called right after them can
// lose them (Node's `process` documentation, "A note on process I/O"). An
// empty write's callback runs once every write before it has been handed to
// the system. Each stream gets one, under a short bound, so an exit is never
// held by a stream that no longer drains.
//
// A stream that takes nothing more (its reader is gone: `up | head`, a
// supervisor that closed its pipe, a terminal closed) answers a write with an
// error, and emits 'error', which throws when nothing listens. Every write
// made here goes through `writeTolerant`, which listens first: the error is
// absorbed, the write counts as done, and the exit comes with the code asked.

/** How long the exit waits for the streams, at most. */
export const EXIT_WRITE_BOUND_MS = 2_000;

/** The part of a writable stream this needs. */
export interface WriteSink {
  write(chunk: string, cb: (err?: Error | null) => void): boolean;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

const absorbing = new WeakSet<WriteSink>();

/**
 * Writes `text` to `stream` so that nothing the stream answers can throw: an
 * 'error' listener is put on the stream once, before its first write, and
 * kept until the process ends. `done` is called once the write is over,
 * whatever its outcome.
 */
export function writeTolerant(stream: WriteSink, text: string, done: () => void = () => {}): void {
  if (!absorbing.has(stream)) {
    stream.on('error', () => {});
    absorbing.add(stream);
  }
  try {
    stream.write(text, () => done());
  } catch {
    // A stream that refuses the write takes nothing more: the write is over.
    done();
  }
}

export async function exitAfterWrites(
  code: number,
  opts: {
    streams?: readonly WriteSink[];
    exit?: (code: number) => void;
  } = {},
): Promise<void> {
  const streams = opts.streams ?? [process.stdout, process.stderr];
  const exit = opts.exit ?? ((c: number) => process.exit(c));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, EXIT_WRITE_BOUND_MS);
  });
  const written = Promise.all(
    streams.map((s) => new Promise<void>((resolve) => writeTolerant(s, '', resolve))),
  );
  await Promise.race([written, bound]);
  clearTimeout(timer);
  exit(code);
}
