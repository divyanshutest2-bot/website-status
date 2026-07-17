/**
 * HTTP request step.
 *
 * Uses the native Fetch API to issue a request, manually following redirects so
 * we can count them, detect loops, cap the chain, and capture the final URL.
 * Falls back from HEAD to GET when a server does not support HEAD.
 *
 * @module checker/http
 */

import type {
  CheckerErrorCode,
  HttpResult,
  ResolvedCheckerOptions,
} from '../types/index.js';
import { elapsedMs, now } from '../utils/timing.js';
import { normalizeError } from '../utils/errors.js';

/** HTTP status codes that indicate a redirect. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Perform the HTTP step: request the URL, follow redirects manually, and
 * capture timing and metadata for the final response.
 *
 * @param initialUrl - The normalized starting URL.
 * @param options - Resolved options (timeout, maxRedirects, userAgent).
 * @param signal - Optional external abort signal (composed with the timeout).
 * @returns An {@link HttpResult}. Never throws.
 */
export async function performHttp(
  initialUrl: string,
  options: ResolvedCheckerOptions,
  signal?: AbortSignal,
): Promise<HttpResult> {
  const overallStart = now();
  const visited = new Set<string>();
  let currentUrl = initialUrl;
  let method: 'HEAD' | 'GET' = 'HEAD';
  let redirects = 0;
  let ttfb: number | null = null;

  // The redirect loop follows up to maxRedirects hops. Each hop is a single
  // fetch with redirect handling set to 'manual'.
  for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
    // Loop detection: if we have already requested this exact URL, bail out.
    if (visited.has(currentUrl)) {
      return failure(
        currentUrl,
        redirects,
        method,
        'REDIRECT_LOOP',
        'Redirect loop detected',
        elapsedMs(overallStart),
      );
    }
    visited.add(currentUrl);

    const hopStart = now();
    let response: Response;
    try {
      const attempt = await fetchWithFallback(currentUrl, method, options, signal);
      response = attempt.response;
      // The method used may have changed if HEAD fell back to GET; once we have
      // fallen back to GET we stay on GET for subsequent hops.
      method = attempt.method;
    } catch (err) {
      const normalized = normalizeError(err);
      return failure(
        currentUrl,
        redirects,
        method,
        normalized.code,
        normalized.message,
        elapsedMs(overallStart),
      );
    }

    // TTFB is captured on the first hop's response headers arriving.
    ttfb ??= elapsedMs(hopStart);

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      // Drain/close the redirect body to free the socket promptly.
      await discardBody(response);

      if (!location) {
        // A redirect status without a Location header — treat as terminal.
        return success(response, currentUrl, redirects, method, ttfb, overallStart);
      }

      if (hop >= options.maxRedirects) {
        return failure(
          currentUrl,
          redirects,
          method,
          'TOO_MANY_REDIRECTS',
          `Exceeded maximum of ${options.maxRedirects} redirects`,
          elapsedMs(overallStart),
        );
      }

      currentUrl = resolveLocation(currentUrl, location);
      redirects += 1;
      continue;
    }

    // Terminal (non-redirect) response.
    const contentLength = await measureContentLength(response, method);
    return {
      ok: true,
      status: response.status,
      finalUrl: currentUrl,
      redirects,
      method,
      headers: headersToObject(response.headers),
      contentLength,
      ttfb,
      responseTime: elapsedMs(overallStart),
      error: null,
      errorCode: null,
    };
  }

  // The loop exhausted maxRedirects without reaching a terminal response.
  return failure(
    currentUrl,
    redirects,
    method,
    'TOO_MANY_REDIRECTS',
    `Exceeded maximum of ${options.maxRedirects} redirects`,
    elapsedMs(overallStart),
  );
}

/**
 * Issue a single fetch with a per-request timeout, retrying with GET if the
 * server rejects HEAD (405/501, or some servers return 400).
 *
 * @param url - The URL to request.
 * @param method - The preferred method (HEAD on first attempt).
 * @param options - Resolved options.
 * @param externalSignal - Optional caller abort signal.
 * @returns The `Response` plus the method that actually produced it.
 */
async function fetchWithFallback(
  url: string,
  method: 'HEAD' | 'GET',
  options: ResolvedCheckerOptions,
  externalSignal?: AbortSignal,
): Promise<{ response: Response; method: 'HEAD' | 'GET' }> {
  if (method !== 'HEAD') {
    const response = await timedFetch(url, method, options, externalSignal);
    return { response, method };
  }

  // HEAD attempt. Some servers neither support HEAD nor reject it cleanly —
  // they simply stall until the request times out. We therefore treat both an
  // explicit "unsupported" status AND a HEAD timeout as a signal to fall back
  // to GET, using a shorter probe budget for the HEAD so the fallback still
  // fits within the overall timeout.
  const headBudget = Math.max(1500, Math.floor(options.timeout / 2));
  try {
    const response = await timedFetch(
      url,
      'HEAD',
      { ...options, timeout: headBudget },
      externalSignal,
    );
    if (headIsUnsupported(response.status)) {
      await discardBody(response);
      const getResponse = await timedFetch(url, 'GET', options, externalSignal);
      return { response: getResponse, method: 'GET' };
    }
    return { response, method: 'HEAD' };
  } catch (err) {
    // If the caller aborted, propagate; otherwise fall back to GET.
    if (externalSignal?.aborted) {
      throw err;
    }
    const getResponse = await timedFetch(url, 'GET', options, externalSignal);
    return { response: getResponse, method: 'GET' };
  }
}

/**
 * Whether a status code suggests the server does not support HEAD.
 */
function headIsUnsupported(status: number): boolean {
  return status === 405 || status === 501 || status === 400;
}

/**
 * Perform a fetch with a composed timeout + external abort signal.
 *
 * @param url - Target URL.
 * @param method - HTTP method.
 * @param options - Resolved options (timeout, userAgent).
 * @param externalSignal - Optional caller signal.
 * @returns The `Response`.
 */
async function timedFetch(
  url: string,
  method: 'HEAD' | 'GET',
  options: ResolvedCheckerOptions,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout);

  // Forward external cancellation into our controller.
  const onExternalAbort = (): void => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    return await fetch(url, {
      method,
      // We follow redirects ourselves to count and cap them.
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': options.userAgent,
        Accept: '*/*',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Resolve a (possibly relative) Location header against the current URL.
 *
 * @param base - The URL the redirect was received from.
 * @param location - The raw Location header value.
 * @returns An absolute URL string.
 */
function resolveLocation(base: string, location: string): string {
  try {
    return new URL(location, base).toString();
  } catch {
    // A malformed Location — return as-is so loop detection can catch it.
    return location;
  }
}

/**
 * Convert a `Headers` object to a plain record with lower-cased keys.
 */
function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/**
 * Determine the content length: prefer the header, fall back to measuring the
 * body (only for GET responses, where a body is actually delivered).
 *
 * A HEAD response never carries a body: even though undici exposes a
 * `response.body` stream, that stream never produces data or closes, so reading
 * it would block until the request times out. We therefore only ever read the
 * body for GET.
 *
 * @param response - The terminal response.
 * @param method - The method that produced the response.
 * @returns The content length in bytes, or null if unknown.
 */
async function measureContentLength(
  response: Response,
  method: 'HEAD' | 'GET',
): Promise<number | null> {
  const header = response.headers.get('content-length');
  if (header !== null) {
    const parsed = Number.parseInt(header, 10);
    if (Number.isFinite(parsed)) {
      if (method === 'GET') {
        await discardBody(response);
      }
      return parsed;
    }
  }

  // No usable header. Only GET responses have a readable body to measure.
  if (method === 'HEAD' || !response.body) {
    return null;
  }
  try {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength;
  } catch {
    return null;
  }
}

/**
 * Release the underlying socket for a response we are not going to read.
 *
 * We cancel the body stream rather than awaiting `arrayBuffer()`: cancelling is
 * non-blocking and, crucially, safe for HEAD responses whose `body` stream in
 * undici never produces data or closes (awaiting it would hang until timeout).
 * Cancelling instructs undici to discard the connection promptly.
 */
async function discardBody(response: Response): Promise<void> {
  try {
    if (response.body && !response.bodyUsed) {
      await response.body.cancel();
    }
  } catch {
    // Ignore errors cancelling the body; the socket will be reclaimed regardless.
  }
}

/**
 * Build a successful {@link HttpResult} for a terminal (non-redirect) response.
 */
async function success(
  response: Response,
  finalUrl: string,
  redirects: number,
  method: 'HEAD' | 'GET',
  ttfb: number | null,
  overallStart: bigint,
): Promise<HttpResult> {
  const contentLength = await measureContentLength(response, method);
  return {
    ok: true,
    status: response.status,
    finalUrl,
    redirects,
    method,
    headers: headersToObject(response.headers),
    contentLength,
    ttfb,
    responseTime: elapsedMs(overallStart),
    error: null,
    errorCode: null,
  };
}

/**
 * Build a failed {@link HttpResult}.
 */
function failure(
  finalUrl: string,
  redirects: number,
  method: 'HEAD' | 'GET',
  errorCode: CheckerErrorCode,
  error: string,
  responseTime: number,
): HttpResult {
  return {
    ok: false,
    status: null,
    finalUrl,
    redirects,
    method,
    headers: {},
    contentLength: null,
    ttfb: null,
    responseTime,
    error,
    errorCode,
  };
}
