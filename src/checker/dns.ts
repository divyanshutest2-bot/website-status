/**
 * DNS resolution step.
 *
 * Resolves a hostname to one or more IP addresses using the Node `dns` module,
 * with support for IPv4/IPv6 preference, timeouts, and literal-IP short-circuit.
 *
 * @module checker/dns
 */

import { promises as dnsPromises, setDefaultResultOrder } from 'node:dns';
import type { DnsResult, IpFamily, ResolvedCheckerOptions } from '../types/index.js';
import { detectIpLiteral, stripIpv6Brackets } from '../utils/url.js';
import { elapsedMs, now } from '../utils/timing.js';
import { extractMessage } from '../utils/errors.js';

// Prefer the order returned by the resolver rather than reordering IPv4 first.
// This gives more predictable results across platforms while still honouring
// an explicit family preference below.
setDefaultResultOrder('verbatim');

/**
 * Resolve a hostname to IP addresses.
 *
 * If the hostname is already an IP literal, resolution is skipped and the
 * literal is returned immediately with a lookup time of 0.
 *
 * The `dns.lookup` call is used (rather than `dns.resolve`) because it honours
 * the operating system's resolver configuration — including `/etc/hosts` — which
 * matches how the subsequent HTTP client will resolve the name.
 *
 * @param hostname - The hostname to resolve (IPv6 may be bracketed).
 * @param options - Resolved checker options (uses `timeout` and `ipFamily`).
 * @returns A {@link DnsResult} describing the outcome. Never throws.
 */
export async function resolveDns(
  hostname: string,
  options: ResolvedCheckerOptions,
): Promise<DnsResult> {
  const bareHost = stripIpv6Brackets(hostname);

  // Short-circuit: the host is already an IP address.
  const literalFamily = detectIpLiteral(bareHost);
  if (literalFamily !== null) {
    return {
      resolved: true,
      ip: bareHost,
      addresses: [bareHost],
      family: literalFamily,
      lookupTime: 0,
      error: null,
    };
  }

  const start = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout);

  try {
    const records = await lookupAll(bareHost, options.ipFamily, controller.signal);
    const lookupTime = elapsedMs(start);

    if (records.length === 0) {
      return failure('No addresses returned by resolver', lookupTime);
    }

    const primary = records[0]!;
    return {
      resolved: true,
      ip: primary.address,
      addresses: records.map((r) => r.address),
      family: primary.family as IpFamily,
      lookupTime,
      error: null,
    };
  } catch (err) {
    const lookupTime = elapsedMs(start);
    if (controller.signal.aborted) {
      return failure('DNS lookup timed out', lookupTime);
    }
    return failure(extractMessage(err), lookupTime);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Perform a `dns.lookup` returning all addresses, honouring family preference
 * and an abort signal.
 *
 * @param hostname - The bare hostname (no brackets).
 * @param ipFamily - 0 for either family, or 4/6 to force a family.
 * @param signal - Abort signal used to enforce the timeout.
 * @returns An array of `{ address, family }` records.
 */
async function lookupAll(
  hostname: string,
  ipFamily: 0 | 4 | 6,
  signal: AbortSignal,
): Promise<Array<{ address: string; family: number }>> {
  // `dns.lookup` does not accept an AbortSignal, so we race it against an
  // abort-triggered rejection to enforce the timeout deterministically.
  const lookupPromise = dnsPromises.lookup(hostname, {
    all: true,
    family: ipFamily,
    verbatim: true,
  });

  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const abortPromise = new Promise<never>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new DOMException('Aborted', 'AbortError')),
      { once: true },
    );
  });

  const result = await Promise.race([lookupPromise, abortPromise]);
  return result;
}

/**
 * Construct a failed {@link DnsResult}.
 *
 * @param message - The error message.
 * @param lookupTime - Time spent before the failure, in milliseconds.
 * @returns A failed {@link DnsResult}.
 */
function failure(message: string, lookupTime: number): DnsResult {
  return {
    resolved: false,
    ip: null,
    addresses: [],
    family: null,
    lookupTime,
    error: message,
  };
}
