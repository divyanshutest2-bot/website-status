/**
 * Shared type definitions for the Website Status Checker.
 *
 * These types describe the shape of every intermediate result produced by the
 * checker pipeline (DNS, TCP, SSL, HTTP) as well as the final aggregated report
 * returned to the caller.
 *
 * @module types
 */

/**
 * High-level classification of a website's status.
 *
 * - `UP`      — The server responded with a status code that indicates the site
 *               is reachable and functioning (2xx, most 3xx, and auth-related
 *               4xx such as 401/403).
 * - `WARNING` — The server responded, but with a code that signals server-side
 *               trouble or throttling (429, 5xx).
 * - `DOWN`    — The site could not be reached at all (DNS failure, connection
 *               refused, timeout, SSL handshake failure, etc.).
 */
export type SiteStatus = 'UP' | 'WARNING' | 'DOWN';

/**
 * Machine-readable error codes surfaced in the final report.
 *
 * These normalize the many low-level Node.js/OS error codes into a small,
 * stable set that callers can branch on.
 */
export type CheckerErrorCode =
  | 'INVALID_URL'
  | 'DNS_RESOLUTION_FAILED'
  | 'SERVER_UNREACHABLE'
  | 'CONNECTION_REFUSED'
  | 'CONNECTION_TIMEOUT'
  | 'NETWORK_UNREACHABLE'
  | 'SSL_HANDSHAKE_FAILED'
  | 'SSL_INVALID'
  | 'REDIRECT_LOOP'
  | 'TOO_MANY_REDIRECTS'
  | 'RATE_LIMITED'
  | 'ECONNRESET'
  | 'SOCKET_HANG_UP'
  | 'REQUEST_FAILED'
  | 'UNKNOWN';

/** The IP address family used for a connection. */
export type IpFamily = 4 | 6;

/**
 * Result of the DNS resolution step.
 */
export interface DnsResult {
  /** Whether the domain resolved to at least one address. */
  resolved: boolean;
  /** The primary IP address selected for subsequent connection attempts. */
  ip: string | null;
  /** All resolved addresses, in the order they will be attempted. */
  addresses: string[];
  /** IP family of the primary address (4 = IPv4, 6 = IPv6). */
  family: IpFamily | null;
  /** Time taken to resolve the domain, in milliseconds. */
  lookupTime: number;
  /** Error message if resolution failed, otherwise null. */
  error: string | null;
}

/**
 * Result of a single TCP connection attempt to one port.
 */
export interface TcpPortResult {
  /** The port that was probed. */
  port: number;
  /** Whether a TCP connection was successfully established. */
  reachable: boolean;
  /** Time taken to establish the connection, in milliseconds (null on failure). */
  connectTime: number | null;
  /** Error message if the connection failed, otherwise null. */
  error: string | null;
}

/**
 * Aggregated result of the TCP connection step across all probed ports.
 */
export interface TcpResult {
  /** Whether at least one of the probed ports accepted a connection. */
  reachable: boolean;
  /** Per-port connection results. */
  ports: TcpPortResult[];
  /**
   * The fastest successful connection time across all ports, in milliseconds.
   * Null if no port was reachable.
   */
  connectTime: number | null;
}

/**
 * Result of the SSL/TLS certificate validation step.
 */
export interface SslResult {
  /** Whether SSL validation was applicable (i.e. the target uses HTTPS). */
  checked: boolean;
  /** Whether the certificate is present, trusted, and matches the hostname. */
  valid: boolean;
  /** Certificate "valid to" date as an ISO date string (YYYY-MM-DD), or null. */
  expires: string | null;
  /** Days remaining until the certificate expires (negative if already expired). */
  daysRemaining: number | null;
  /** Whether the certificate's hostname matches the requested host. */
  hostnameValid: boolean;
  /** The certificate issuer's common name / organization, if available. */
  issuer: string | null;
  /** Time taken to complete the TLS handshake, in milliseconds. */
  handshakeTime: number | null;
  /** Error message if validation failed, otherwise null. */
  error: string | null;
}

/**
 * Result of the HTTP request step, including redirect handling.
 */
export interface HttpResult {
  /** Whether an HTTP response was successfully received. */
  ok: boolean;
  /** The final HTTP status code after following redirects. */
  status: number | null;
  /** The final URL after following all redirects. */
  finalUrl: string;
  /** Number of redirects that were followed. */
  redirects: number;
  /** The HTTP method that produced the final response (HEAD or GET). */
  method: 'HEAD' | 'GET';
  /** Response headers as a plain object (lower-cased keys). */
  headers: Record<string, string>;
  /** Content length in bytes, derived from the header or measured body. */
  contentLength: number | null;
  /** Time to first byte, in milliseconds. */
  ttfb: number | null;
  /** Total time for the HTTP step (all redirects), in milliseconds. */
  responseTime: number | null;
  /** Error message if the request failed, otherwise null. */
  error: string | null;
  /** Normalized error code if the request failed, otherwise null. */
  errorCode: CheckerErrorCode | null;
}

/**
 * Fine-grained performance timings, all in milliseconds.
 */
export interface PerformanceTimings {
  /** DNS resolution time. */
  dnsLookup: number | null;
  /** TCP connection time. */
  tcpConnect: number | null;
  /** TLS handshake time. */
  tlsHandshake: number | null;
  /** Time to first byte. */
  ttfb: number | null;
  /** Total end-to-end response time. */
  total: number | null;
}

/**
 * The SSL summary embedded in the final report.
 */
export interface SslSummary {
  valid: boolean;
  expires: string | null;
  daysRemaining: number | null;
}

/**
 * The DNS summary embedded in the final report.
 */
export interface DnsSummary {
  resolved: boolean;
  ip: string | null;
}

/**
 * The final, structured report returned by {@link checkWebsite}.
 *
 * This is the public contract of the library and matches the documented JSON
 * schema exactly.
 */
export interface StatusReport {
  /** High-level classification. */
  status: SiteStatus;
  /** The normalized URL that was checked. */
  url: string;
  /** The final URL after following redirects (equals `url` if none). */
  finalUrl: string;
  /** Final HTTP status code, or null if no response was received. */
  httpStatus: number | null;
  /** Total response time in milliseconds. */
  responseTime: number | null;
  /** DNS lookup time in milliseconds. */
  dnsLookup: number | null;
  /** TCP connect time in milliseconds. */
  tcpConnect: number | null;
  /** TLS handshake time in milliseconds. */
  tlsHandshake: number | null;
  /** Time to first byte in milliseconds. */
  ttfb: number | null;
  /** SSL certificate summary. */
  ssl: SslSummary;
  /** DNS resolution summary. */
  dns: DnsSummary;
  /** Number of redirects followed. */
  redirects: number;
  /** Normalized, human-readable error reason, or null on success. */
  error: string | null;
  /** Machine-readable error code, or null on success. */
  errorCode: CheckerErrorCode | null;
  /** ISO 8601 timestamp of when the check completed. */
  checkedAt: string;
}

/**
 * Outage tracking data, attached to a report by the API layer.
 *
 * The core checker is stateless; downtime is tracked at the API boundary where
 * repeated checks of the same URL can be correlated over time.
 */
export interface DowntimeInfo {
  /**
   * ISO 8601 timestamp of the first failed check of the current outage, or null
   * if the site is currently UP/WARNING (no active outage).
   */
  downSince: string | null;
  /**
   * Number of seconds the site has been continuously down, or null if it is not
   * currently down. Always at least 0.
   */
  downtimeSeconds: number | null;
}

/**
 * A {@link StatusReport} enriched with outage tracking, as returned by the API.
 */
export type StatusReportWithDowntime = StatusReport & {
  downtime: DowntimeInfo;
};

/**
 * Configuration for a single website check.
 *
 * All fields are optional; sensible production defaults are applied by
 * {@link resolveOptions}.
 */
export interface CheckerOptions {
  /** Per-operation timeout in milliseconds. Default: 10000. */
  timeout?: number;
  /** Maximum number of redirects to follow before failing. Default: 5. */
  maxRedirects?: number;
  /** Number of retry attempts for transient failures. Default: 2. */
  retries?: number;
  /** Base delay (ms) for exponential backoff between retries. Default: 300. */
  retryBaseDelay?: number;
  /** Maximum backoff delay (ms) between retries. Default: 5000. */
  retryMaxDelay?: number;
  /** Custom User-Agent header sent with HTTP requests. */
  userAgent?: string;
  /**
   * IP family preference for DNS resolution and connections.
   * - 0: prefer the OS default / either family (default)
   * - 4: force IPv4
   * - 6: force IPv6
   */
  ipFamily?: 0 | 4 | 6;
  /** Ports to probe during the TCP step. Default: [443, 80]. */
  ports?: number[];
}

/**
 * Fully-resolved checker options with all defaults applied.
 * @internal
 */
export interface ResolvedCheckerOptions {
  timeout: number;
  maxRedirects: number;
  retries: number;
  retryBaseDelay: number;
  retryMaxDelay: number;
  userAgent: string;
  ipFamily: 0 | 4 | 6;
  ports: number[];
}

/**
 * A normalized representation of a target URL.
 */
export interface NormalizedTarget {
  /** The fully-qualified, normalized URL (always includes a scheme). */
  url: string;
  /** The parsed URL object. */
  parsed: URL;
  /** The hostname (no port). */
  hostname: string;
  /** The effective port (explicit or scheme default). */
  port: number;
  /** Whether the target uses HTTPS. */
  isHttps: boolean;
}
