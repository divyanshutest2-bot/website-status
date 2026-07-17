/**
 * High-resolution timing helpers.
 *
 * Uses {@link process.hrtime.bigint} for monotonic, nanosecond-precision
 * measurements that are immune to wall-clock adjustments.
 *
 * @module utils/timing
 */

/**
 * Capture a monotonic timestamp suitable for measuring durations.
 *
 * @returns A nanosecond-precision timestamp as a bigint.
 */
export function now(): bigint {
  return process.hrtime.bigint();
}

/**
 * Compute the elapsed milliseconds between a start timestamp and now.
 *
 * @param start - A timestamp previously obtained from {@link now}.
 * @returns Elapsed time in milliseconds, rounded to the nearest integer.
 */
export function elapsedMs(start: bigint): number {
  const deltaNs = process.hrtime.bigint() - start;
  return Math.round(Number(deltaNs) / 1_000_000);
}

/**
 * Compute the elapsed milliseconds between two timestamps.
 *
 * @param start - The earlier timestamp from {@link now}.
 * @param end - The later timestamp from {@link now}.
 * @returns Elapsed time in milliseconds, rounded to the nearest integer.
 */
export function durationMs(start: bigint, end: bigint): number {
  return Math.round(Number(end - start) / 1_000_000);
}

/**
 * Resolve after the given number of milliseconds.
 *
 * @param ms - Delay in milliseconds.
 * @param signal - Optional AbortSignal to cancel the delay early.
 * @returns A promise that resolves when the delay elapses, or rejects if
 *          the signal is aborted.
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
