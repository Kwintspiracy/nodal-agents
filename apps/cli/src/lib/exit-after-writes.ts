// exit-after-writes.ts — exit once standard output and standard error have
// taken what was written to them.
//
// Writes to a pipe are asynchronous on POSIX, and writes to a terminal are
// asynchronous on Windows: a `process.exit()` called right after them can
// lose them (Node's `process` documentation, "A note on process I/O"). An
// empty write's callback runs once every write before it has been handed to
// the system. Each stream gets one, under a short bound, so an exit is never
// held by a stream that no longer drains.

/** How long the exit waits for the streams, at most. */
export const EXIT_WRITE_BOUND_MS = 2_000;

/** The part of a writable stream this needs. */
export interface WriteSink {
  write(chunk: string, cb: () => void): boolean;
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
    streams.map(
      (s) =>
        new Promise<void>((resolve) => {
          try {
            s.write('', () => resolve());
          } catch {
            // A stream that refuses a write takes nothing more: nothing to wait for.
            resolve();
          }
        }),
    ),
  );
  await Promise.race([written, bound]);
  clearTimeout(timer);
  exit(code);
}
