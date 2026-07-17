/**
 * Website Status Checker — pipeline orchestrator.
 *
 * Runs the full validation pipeline for a single target:
 *   1. Normalize the URL.
 *   2. DNS resolution (fail-fast if it fails).
 *   3. TCP connectivity (fail-fast if unreachable).
 *   4. SSL validation (HTTPS only).
 *   5. HTTP request with redirect handling.
 *   6. Status classification and performance aggregation.
 *
 * The pipeline never throws for network-level problems — every outcome is
 * returned as a structured {@link StatusReport}. Only programmer errors
 * (which are not expected) would propagate.
 *
 * @module checker
 */

import type {
  CheckerErrorCode,
  CheckerOptions,
  DnsResult,
  HttpResult,
  NormalizedTarget,
  ResolvedCheckerOptions,
  SslResult,
  StatusReport,
  TcpResult,
} from '../types/index.js';
import { resolveOptions } from '../utils/options.js';
import { InvalidUrlError, normalizeUrl } from '../utils/url.js';
import { withRetry } from '../utils/retry.js';
import { resolveDns } from './dns.js';
import { checkTcp } from './tcp.js';
import { validateSsl } from './ssl.js';
import { performHttp } from './http.js';
import { classifyStatus } from './status.js';
import { aggregatePerformance } from './performance.js';

export type {
  CheckerOptions,
  StatusReport,
  SiteStatus,
  CheckerErrorCode,
} from '../types/index.js';

/** An SSL result representing "not applicable" (plain HTTP target). */
const SSL_NOT_APPLICABLE: SslResult = {
  checked: false,
  valid: false,
  expires: null,
  daysRemaining: null,
  hostnameValid: false,
  issuer: null,
  handshakeTime: null,
  error: null,
};

/**
 * Check the status of a single website.
 *
 * @param input - A URL or bare domain (e.g. `google.com`, `https://x.com`).
 * @param options - Optional configuration overrides.
 * @param signal - Optional abort signal to cancel the whole check.
 * @returns A structured {@link StatusReport}. Never throws for network errors.
 *
 * @example
 * const report = await checkWebsite('google.com');
 * console.log(report.status); // 'UP'
 */
export async function checkWebsite(
  input: string,
  options: CheckerOptions = {},
  signal?: AbortSignal,
): Promise<StatusReport> {
  const resolved = resolveOptions(options);
  const checkedAt = new Date().toISOString();

  // --- Normalize the URL ---------------------------------------------------
  let target: NormalizedTarget;
  try {
    target = normalizeUrl(input);
  } catch (err) {
    const message =
      err instanceof InvalidUrlError ? err.message : 'The URL is invalid';
    return downReport(String(input), 'INVALID_URL', message, checkedAt);
  }

  // --- Step 1: DNS ---------------------------------------------------------
  const dns = await resolveDns(target.hostname, resolved);
  if (!dns.resolved || dns.ip === null) {
    return buildReport({
      target,
      dns,
      tcp: unreachableTcp(),
      ssl: SSL_NOT_APPLICABLE,
      http: transportFailure(target.url, 'DNS_RESOLUTION_FAILED', 'DNS Resolution Failed'),
      checkedAt,
    });
  }

  // --- Step 2: TCP ---------------------------------------------------------
  const tcp = await checkTcp(dns.ip, { ...resolved, ports: choosePorts(target, resolved) });
  if (!tcp.reachable) {
    return buildReport({
      target,
      dns,
      tcp,
      ssl: SSL_NOT_APPLICABLE,
      http: transportFailure(target.url, 'SERVER_UNREACHABLE', 'Server Unreachable'),
      checkedAt,
    });
  }

  // --- Step 3: SSL (HTTPS only) -------------------------------------------
  let ssl: SslResult = SSL_NOT_APPLICABLE;
  if (target.isHttps) {
    ssl = await validateSsl(dns.ip, target.hostname, target.port, resolved);
    // A hard TLS failure (no handshake at all) means the site is unreachable
    // over HTTPS — report it as DOWN before wasting an HTTP attempt.
    if (ssl.handshakeTime === null && ssl.error) {
      return buildReport({
        target,
        dns,
        tcp,
        ssl,
        http: transportFailure(target.url, 'SSL_HANDSHAKE_FAILED', ssl.error),
        checkedAt,
      });
    }
  }

  // --- Step 4/5: HTTP with retries + backoff ------------------------------
  const http = await runHttpWithRetry(target.url, resolved, signal);

  return buildReport({ target, dns, tcp, ssl, http, checkedAt });
}

/**
 * Run the HTTP step wrapped in the retry/backoff policy. The HTTP step itself
 * never throws, so we re-throw its failure internally to let {@link withRetry}
 * decide whether a *transient* error is worth another attempt.
 *
 * @param url - The normalized URL.
 * @param options - Resolved options.
 * @param signal - Optional external abort signal.
 * @returns The final {@link HttpResult}.
 */
async function runHttpWithRetry(
  url: string,
  options: ResolvedCheckerOptions,
  signal?: AbortSignal,
): Promise<HttpResult> {
  try {
    return await withRetry(
      async () => {
        const result = await performHttp(url, options, signal);
        if (!result.ok && isRetryableHttp(result.errorCode)) {
          // Throw a typed error carrying the result so the final failure still
          // has the structured data if all retries are exhausted.
          throw new HttpAttemptError(result);
        }
        return result;
      },
      {
        retries: options.retries,
        baseDelay: options.retryBaseDelay,
        maxDelay: options.retryMaxDelay,
        signal,
        shouldRetry: (err) => err instanceof HttpAttemptError,
      },
    );
  } catch (err) {
    if (err instanceof HttpAttemptError) {
      return err.result;
    }
    // Abort or unexpected error: surface a structured failure.
    return transportFailure(url, 'REQUEST_FAILED', 'The request failed');
  }
}

/**
 * Internal error carrying a failed {@link HttpResult} through the retry loop.
 */
class HttpAttemptError extends Error {
  constructor(public readonly result: HttpResult) {
    super(result.error ?? 'HTTP attempt failed');
    this.name = 'HttpAttemptError';
  }
}

/**
 * Whether an HTTP-step error code represents a transient condition that merits
 * a retry.
 */
function isRetryableHttp(code: CheckerErrorCode | null): boolean {
  return (
    code === 'CONNECTION_TIMEOUT' ||
    code === 'ECONNRESET' ||
    code === 'SOCKET_HANG_UP' ||
    code === 'NETWORK_UNREACHABLE'
  );
}

/**
 * Choose which ports to probe based on the target scheme, so that a plain HTTP
 * target probes 80 first and an HTTPS target probes 443 first, while still
 * honouring an explicit port on the URL.
 */
function choosePorts(
  target: NormalizedTarget,
  options: ResolvedCheckerOptions,
): number[] {
  // If the URL specified a non-default port, probe exactly that port.
  const isDefaultPort =
    (target.isHttps && target.port === 443) ||
    (!target.isHttps && target.port === 80);
  if (!isDefaultPort) {
    return [target.port];
  }
  return options.ports;
}

/**
 * The arguments needed to assemble a final report.
 */
interface ReportInputs {
  target: NormalizedTarget;
  dns: DnsResult;
  tcp: TcpResult;
  ssl: SslResult;
  http: HttpResult;
  checkedAt: string;
}

/**
 * Assemble the final {@link StatusReport} from all step results.
 *
 * @param inputs - The per-step results and metadata.
 * @returns The completed report.
 */
function buildReport(inputs: ReportInputs): StatusReport {
  const { target, dns, tcp, ssl, http, checkedAt } = inputs;
  const perf = aggregatePerformance(dns, tcp, ssl, http);
  const status = classifyStatus(http);

  return {
    status,
    url: target.url,
    finalUrl: http.finalUrl || target.url,
    httpStatus: http.status,
    responseTime: perf.total,
    dnsLookup: perf.dnsLookup,
    tcpConnect: perf.tcpConnect,
    tlsHandshake: perf.tlsHandshake,
    ttfb: perf.ttfb,
    ssl: {
      valid: ssl.valid,
      expires: ssl.expires,
      daysRemaining: ssl.daysRemaining,
    },
    dns: {
      resolved: dns.resolved,
      ip: dns.ip,
    },
    redirects: http.redirects,
    error: http.error,
    errorCode: http.errorCode,
    checkedAt,
  };
}

/**
 * Build a DOWN report for a pre-network failure (e.g. invalid URL).
 */
function downReport(
  url: string,
  code: CheckerErrorCode,
  reason: string,
  checkedAt: string,
): StatusReport {
  return {
    status: 'DOWN',
    url,
    finalUrl: url,
    httpStatus: null,
    responseTime: null,
    dnsLookup: null,
    tcpConnect: null,
    tlsHandshake: null,
    ttfb: null,
    ssl: { valid: false, expires: null, daysRemaining: null },
    dns: { resolved: false, ip: null },
    redirects: 0,
    error: reason,
    errorCode: code,
    checkedAt,
  };
}

/**
 * Construct a TcpResult representing an unreachable server (no ports probed).
 */
function unreachableTcp(): TcpResult {
  return { reachable: false, ports: [], connectTime: null };
}

/**
 * Construct an HttpResult representing a transport-level failure that stopped
 * the pipeline before an HTTP response was obtained.
 */
function transportFailure(
  url: string,
  code: CheckerErrorCode,
  reason: string,
): HttpResult {
  return {
    ok: false,
    status: null,
    finalUrl: url,
    redirects: 0,
    method: 'HEAD',
    headers: {},
    contentLength: null,
    ttfb: null,
    responseTime: null,
    error: reason,
    errorCode: code,
  };
}
