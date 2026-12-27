/** setTimeout fires at once for anything longer than this. */
export const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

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
