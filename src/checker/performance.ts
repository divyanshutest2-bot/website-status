/**
 * Performance aggregation step.
 *
 * Collects the individual timings produced by the DNS, TCP, SSL, and HTTP steps
 * into a single {@link PerformanceTimings} record, and derives a total.
 *
 * @module checker/performance
 */

import type {
  DnsResult,
  HttpResult,
  PerformanceTimings,
  SslResult,
  TcpResult,
} from '../types/index.js';

/**
 * Aggregate per-step timings into a unified performance summary.
 *
 * The `total` is the sum of the phases that actually ran. This intentionally
 * reflects wall-clock work across the pipeline rather than a single request's
 * internal breakdown, giving a stable end-to-end figure even when a phase is
 * skipped (e.g. no TLS for plain HTTP).
 *
 * @param dns - Result of the DNS step.
 * @param tcp - Result of the TCP step.
 * @param ssl - Result of the SSL step.
 * @param http - Result of the HTTP step.
 * @returns A {@link PerformanceTimings} record.
 */
export function aggregatePerformance(
  dns: DnsResult,
  tcp: TcpResult,
  ssl: SslResult,
  http: HttpResult,
): PerformanceTimings {
  const dnsLookup = dns.resolved ? dns.lookupTime : null;
  const tcpConnect = tcp.reachable ? tcp.connectTime : null;
  const tlsHandshake = ssl.checked ? ssl.handshakeTime : null;
  const ttfb = http.ttfb;

  // Prefer the HTTP step's own measured response time as the total when
  // available, since it captures the real end-to-end request latency including
  // redirects. Otherwise, sum the phases that ran.
  const total =
    http.responseTime !== null
      ? sumDefined([dnsLookup, tcpConnect, tlsHandshake, http.responseTime])
      : sumDefined([dnsLookup, tcpConnect, tlsHandshake, ttfb]);

  return {
    dnsLookup,
    tcpConnect,
    tlsHandshake,
    ttfb,
    total,
  };
}

/**
 * Sum an array of possibly-null numbers, treating null as absent.
 *
 * @param values - The values to sum.
 * @returns The sum of the non-null values, or null if none were present.
 */
function sumDefined(values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v !== null);
  if (present.length === 0) {
    return null;
  }
  return present.reduce((acc, v) => acc + v, 0);
}
