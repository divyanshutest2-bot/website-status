/**
 * Option resolution: applies production defaults to user-supplied options.
 *
 * @module utils/options
 */

import type { CheckerOptions, ResolvedCheckerOptions } from '../types/index.js';

/** The default User-Agent sent with HTTP requests. */
export const DEFAULT_USER_AGENT =
  'WebsiteStatusChecker/1.0 (+https://github.com/website-status-checker)';

/** Production-ready default configuration. */
export const DEFAULT_OPTIONS: ResolvedCheckerOptions = {
  timeout: 10_000,
  maxRedirects: 5,
  retries: 2,
  retryBaseDelay: 300,
  retryMaxDelay: 5_000,
  userAgent: DEFAULT_USER_AGENT,
  ipFamily: 0,
  ports: [443, 80],
};

/**
 * Merge user options over the defaults, validating numeric bounds.
 *
 * @param options - Partial, user-supplied options.
 * @returns A fully-populated {@link ResolvedCheckerOptions}.
 */
export function resolveOptions(
  options: CheckerOptions = {},
): ResolvedCheckerOptions {
  const timeout = clampPositive(options.timeout, DEFAULT_OPTIONS.timeout);
  const maxRedirects = clampNonNegative(
    options.maxRedirects,
    DEFAULT_OPTIONS.maxRedirects,
  );
  const retries = clampNonNegative(options.retries, DEFAULT_OPTIONS.retries);
  const retryBaseDelay = clampPositive(
    options.retryBaseDelay,
    DEFAULT_OPTIONS.retryBaseDelay,
  );
  const retryMaxDelay = clampPositive(
    options.retryMaxDelay,
    DEFAULT_OPTIONS.retryMaxDelay,
  );

  const ports =
    Array.isArray(options.ports) && options.ports.length > 0
      ? options.ports.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
      : DEFAULT_OPTIONS.ports;

  return {
    timeout,
    maxRedirects,
    retries,
    retryBaseDelay,
    retryMaxDelay: Math.max(retryMaxDelay, retryBaseDelay),
    userAgent: options.userAgent?.trim() || DEFAULT_OPTIONS.userAgent,
    ipFamily: options.ipFamily ?? DEFAULT_OPTIONS.ipFamily,
    ports: ports.length > 0 ? ports : DEFAULT_OPTIONS.ports,
  };
}

/**
 * Return `value` if it is a positive finite number, otherwise `fallback`.
 */
function clampPositive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/**
 * Return `value` if it is a non-negative finite number, otherwise `fallback`.
 */
function clampNonNegative(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}
