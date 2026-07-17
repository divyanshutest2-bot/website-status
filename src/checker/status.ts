/**
 * Status classification step.
 *
 * Maps an HTTP status code (or a transport-level failure) to the high-level
 * {@link SiteStatus} classification.
 *
 * @module checker/status
 */

import type { HttpResult, SiteStatus } from '../types/index.js';

/**
 * HTTP status codes that count as UP even though they are not 2xx.
 * These indicate the server is reachable and responding meaningfully:
 * redirects (already resolved) and auth-gated resources.
 */
const UP_STATUSES = new Set([
  200, 201, 202, 204, // success
  301, 302, 307, 308, // redirects (terminal, if Location was absent/looped resolved)
  401, 403, // authenticated/forbidden — the server is up, just gated
]);

/**
 * HTTP status codes that count as WARNING: the server responded but is
 * signalling trouble or throttling.
 */
const WARNING_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Classify the site's status from the HTTP result.
 *
 * @param http - The result of the HTTP step.
 * @returns The high-level {@link SiteStatus}.
 */
export function classifyStatus(http: HttpResult): SiteStatus {
  // A transport failure (no response at all) means the site is DOWN.
  if (!http.ok || http.status === null) {
    return 'DOWN';
  }

  if (UP_STATUSES.has(http.status)) {
    return 'UP';
  }

  if (WARNING_STATUSES.has(http.status)) {
    return 'WARNING';
  }

  // Any other 2xx/3xx is treated as UP; other 4xx as WARNING; other 5xx as
  // WARNING. This keeps unlisted-but-successful codes from being marked DOWN.
  if (http.status >= 200 && http.status < 400) {
    return 'UP';
  }
  if (http.status >= 400) {
    return 'WARNING';
  }

  return 'DOWN';
}
