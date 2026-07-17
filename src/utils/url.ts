/**
 * URL normalization utilities.
 *
 * Accepts loose user input (bare domains, missing schemes, trailing spaces)
 * and produces a strict, canonical {@link NormalizedTarget}.
 *
 * @module utils/url
 */

import type { NormalizedTarget } from '../types/index.js';

/** Default ports keyed by scheme. */
const DEFAULT_PORTS: Record<string, number> = {
  'http:': 80,
  'https:': 443,
};

/**
 * Error thrown when a URL cannot be normalized into a valid target.
 */
export class InvalidUrlError extends Error {
  constructor(input: string, reason: string) {
    super(`Invalid URL "${input}": ${reason}`);
    this.name = 'InvalidUrlError';
  }
}

/**
 * Normalize an arbitrary URL or bare domain into a canonical target.
 *
 * Rules applied:
 * - Leading/trailing whitespace is trimmed.
 * - If no scheme is present, `https://` is prepended (secure by default).
 * - Only `http:` and `https:` schemes are permitted.
 * - The hostname must be non-empty and contain no spaces.
 *
 * @param input - A URL string or bare domain (e.g. `google.com`).
 * @returns A {@link NormalizedTarget} describing the canonical URL.
 * @throws {InvalidUrlError} If the input cannot be parsed or uses an
 *         unsupported scheme.
 *
 * @example
 * normalizeUrl('google.com')        // https://google.com/
 * normalizeUrl('http://EXAMPLE.com')// http://example.com/
 */
export function normalizeUrl(input: string): NormalizedTarget {
  if (typeof input !== 'string') {
    throw new InvalidUrlError(String(input), 'input is not a string');
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new InvalidUrlError(input, 'input is empty');
  }

  // Prepend a scheme if the input looks like a bare domain. We detect an
  // existing scheme with a conservative regex to avoid mistaking a path or
  // port (e.g. "host:8080") for a scheme.
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new InvalidUrlError(input, 'could not be parsed as a URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidUrlError(
      input,
      `unsupported scheme "${parsed.protocol}" (only http and https are allowed)`,
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname.length === 0) {
    throw new InvalidUrlError(input, 'missing hostname');
  }

  if (!isPlausibleHostname(hostname)) {
    throw new InvalidUrlError(input, `"${hostname}" is not a valid hostname`);
  }

  const isHttps = parsed.protocol === 'https:';
  const schemeDefaultPort = isHttps ? 443 : 80;
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : (DEFAULT_PORTS[parsed.protocol] ?? schemeDefaultPort);

  return {
    url: parsed.toString(),
    parsed,
    hostname,
    port,
    isHttps,
  };
}

/**
 * Determine whether a hostname is plausibly resolvable before we attempt DNS.
 *
 * This is a syntactic gate — not a guarantee the host exists — used to reject
 * obviously malformed input (e.g. `ht!tp`) as INVALID_URL rather than letting
 * it fall through and be misreported as a DNS failure.
 *
 * Accepted:
 * - IPv4 / IPv6 literals (delegated to {@link detectIpLiteral}).
 * - `localhost`.
 * - Dotted domain names whose labels contain only letters, digits, and hyphens
 *   (hyphen not leading/trailing), with a TLD of at least two letters.
 *
 * @param hostname - The lower-cased hostname to validate.
 * @returns True if the hostname is syntactically plausible.
 */
export function isPlausibleHostname(hostname: string): boolean {
  if (detectIpLiteral(hostname) !== null) {
    return true;
  }
  if (hostname === 'localhost') {
    return true;
  }
  // Reject IPv6 brackets that survived without being a valid literal.
  if (hostname.includes('[') || hostname.includes(']')) {
    return false;
  }
  // A valid domain: one or more labels separated by dots, ending in a TLD.
  const domainPattern =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
  return domainPattern.test(hostname);
}

/**
 * Strip the bracket notation from an IPv6 hostname.
 *
 * The WHATWG URL parser stores IPv6 hosts wrapped in brackets (`[::1]`), which
 * is invalid input for the DNS and TLS APIs. This returns the bare address.
 *
 * @param hostname - A hostname that may be a bracketed IPv6 literal.
 * @returns The hostname with surrounding brackets removed.
 */
export function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

/**
 * Determine whether a hostname is already a literal IP address.
 *
 * Used to skip DNS resolution when the target is an IP.
 *
 * @param hostname - The hostname to inspect (IPv6 may be bracketed or bare).
 * @returns The IP family (4 or 6) if it is a literal, otherwise null.
 */
export function detectIpLiteral(hostname: string): 4 | 6 | null {
  const bare = stripIpv6Brackets(hostname);
  // A minimal but robust check: IPv4 is four dotted decimal octets; IPv6
  // contains at least one colon and only hex digits / colons.
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(bare)) {
    const octetsValid = bare
      .split('.')
      .every((octet) => Number.parseInt(octet, 10) <= 255);
    return octetsValid ? 4 : null;
  }
  if (/^[0-9a-fA-F:]+$/.test(bare) && bare.includes(':')) {
    return 6;
  }
  return null;
}
