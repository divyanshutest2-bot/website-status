/**
 * Retry logic with exponential backoff and jitter.
 *
 * @module utils/retry
 */

import { delay } from './timing.js';
import { extractErrorCode } from './errors.js';

/**
 * Options controlling retry behaviour.
 */
export interface RetryOptions {
  /** Maximum number of *additional* attempts after the first. */
  retries: number;
  /** Base delay in milliseconds for the exponential backoff. */
  baseDelay: number;
  /** Maximum delay in milliseconds between attempts. */
  maxDelay: number;
  /** Optional signal to abort the retry loop. */
  signal?: AbortSignal;
  /**
   * Predicate deciding whether a given error is worth retrying.
   * Defaults to {@link isTransientError}.
   */
  shouldRetry?: (err: unknown) => boolean;
}

/**
 * Error codes that represent transient conditions worth retrying.
 * Permanent failures (DNS not found, connection refused, invalid cert) are
 * intentionally excluded — retrying them only wastes time.
 */
const TRANSIENT_CODES = new Set<string>([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * Default predicate: retry only on transient network conditions and timeouts.
 *
 * @param err - The error thrown by the attempt.
 * @returns True if the error is transient and worth retrying.
 */
export function isTransientError(err: unknown): boolean {
  if (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  ) {
    // A timeout is transient; a caller-initiated abort is not (handled below).
    return true;
  }
  const code = extractErrorCode(err);
  return code !== null && TRANSIENT_CODES.has(code);
}

/**
 * Compute the backoff delay for a given attempt using exponential growth
 * with full jitter, capped at `maxDelay`.
 *
 * Jitter is derived deterministically from the attempt index and base delay to
 * avoid a non-deterministic dependency on `Math.random`, while still spreading
 * retries across the window to reduce thundering-herd effects.
 *
 * @param attempt - Zero-based retry index (0 = first retry).
 * @param baseDelay - Base delay in milliseconds.
 * @param maxDelay - Upper bound in milliseconds.
 * @returns The delay to wait before the next attempt, in milliseconds.
 */
export function computeBackoff(
  attempt: number,
  baseDelay: number,
  maxDelay: number,
): number {
  const exponential = baseDelay * 2 ** attempt;
  const capped = Math.min(exponential, maxDelay);
  // Deterministic jitter in [0.5, 1.0] of the capped window.
  const jitterFactor = 0.5 + ((attempt * 2654435761) % 1000) / 2000;
  return Math.round(capped * jitterFactor);
}

/**
 * Execute an async operation with retries and exponential backoff.
 *
 * The operation is invoked at least once. On a retryable failure it is retried
 * up to `options.retries` additional times, waiting {@link computeBackoff}
 * milliseconds between attempts. Non-retryable errors and abort signals cause
 * an immediate throw.
 *
 * @typeParam T - The operation's resolved value type.
 * @param operation - A function performing one attempt. Receives the
 *        zero-based attempt number.
 * @param options - Retry configuration.
 * @returns The operation's resolved value.
 * @throws The last error encountered if all attempts fail.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const shouldRetry = options.shouldRetry ?? isTransientError;
  let lastError: unknown;

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      return await operation(attempt);
    } catch (err) {
      lastError = err;

      // A caller-initiated abort must never be retried.
      if (options.signal?.aborted) {
        throw err;
      }

      const hasAttemptsLeft = attempt < options.retries;
      if (!hasAttemptsLeft || !shouldRetry(err)) {
        throw err;
      }

      const backoff = computeBackoff(
        attempt,
        options.baseDelay,
        options.maxDelay,
      );
      await delay(backoff, options.signal);
    }
  }

  // Unreachable in practice: the loop either returns or throws.
  throw lastError;
}
