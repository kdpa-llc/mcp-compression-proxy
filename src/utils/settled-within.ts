import type { Writable } from 'stream';

/** setTimeout fires at once for anything longer than this. */
export const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

/** How long requests already received may take once the client has closed our input. */
export const LAST_ANSWERS_MS = 10_000;

/**
 * Wait for a promise to settle, but no longer than `ms`. Resolves to whether
 * it did, and never rejects: the promise itself still says how it went.
 */
export async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = promise.then(
    () => true,
    () => true
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(Math.max(ms, 0), LONGEST_TIMEOUT_MS));
  });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait until what was written to a stream so far has left this process, or
 * cannot; exiting before that cuts off a long answer to a slow reader.
 */
export function flushedWithin(stream: Writable, ms: number): Promise<boolean> {
  return settledWithin(new Promise<void>((resolve) => stream.write('', () => resolve())), ms);
}
