/**
 * SSL/TLS certificate validation step.
 *
 * Opens a TLS connection to the target and inspects the peer certificate for
 * presence, trust, hostname match, and expiry. Uses Node's `tls` module
 * directly so we can measure the handshake time and read certificate metadata
 * that `fetch` does not expose.
 *
 * @module checker/ssl
 */

import tls from 'node:tls';
import type { ResolvedCheckerOptions, SslResult } from '../types/index.js';
import { elapsedMs, now } from '../utils/timing.js';
import { extractMessage } from '../utils/errors.js';

/** Milliseconds in one day, used to compute days-remaining. */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Validate the TLS certificate for an HTTPS target.
 *
 * The connection is made to `address` (typically the resolved IP) but the SNI
 * and hostname verification use `servername`, mirroring how a browser connects.
 * `rejectUnauthorized` is left enabled so that untrusted or mismatched
 * certificates surface as a handshake error rather than silently passing.
 *
 * @param address - The IP address or hostname to connect to.
 * @param servername - The hostname used for SNI and certificate verification.
 * @param port - The TLS port (typically 443).
 * @param options - Resolved options (uses `timeout`).
 * @returns An {@link SslResult}. Never throws.
 */
export async function validateSsl(
  address: string,
  servername: string,
  port: number,
  options: ResolvedCheckerOptions,
): Promise<SslResult> {
  // First pass: strict verification. If the handshake succeeds, the
  // certificate is trusted and the hostname matches.
  const strict = await connectAndInspect(
    address,
    servername,
    port,
    options.timeout,
    true,
  );

  if (strict.kind === 'ok') {
    return buildResult(strict, true, servername);
  }

  // The strict handshake failed. Retry with verification disabled so we can
  // still read the certificate and report *why* it is invalid (expired,
  // self-signed, hostname mismatch) rather than a bare failure.
  const lenient = await connectAndInspect(
    address,
    servername,
    port,
    options.timeout,
    false,
  );

  if (lenient.kind === 'ok') {
    return buildResult(lenient, false, servername, strict.error);
  }

  // Could not establish TLS at all (network/timeout/handshake failure).
  return {
    checked: true,
    valid: false,
    expires: null,
    daysRemaining: null,
    hostnameValid: false,
    issuer: null,
    handshakeTime: lenient.handshakeTime,
    error: strict.error ?? lenient.error ?? 'TLS handshake failed',
  };
}

/**
 * The outcome of a single TLS connection attempt.
 */
type ConnectOutcome =
  | {
      kind: 'ok';
      cert: tls.PeerCertificate;
      authorized: boolean;
      authorizationError: string | null;
      handshakeTime: number;
    }
  | {
      kind: 'error';
      error: string;
      handshakeTime: number | null;
    };

/**
 * Establish a TLS connection and capture the peer certificate.
 *
 * @param address - Connection target (IP or hostname).
 * @param servername - SNI / verification hostname.
 * @param port - TLS port.
 * @param timeout - Handshake timeout in milliseconds.
 * @param rejectUnauthorized - Whether to enforce certificate trust.
 * @returns A {@link ConnectOutcome}.
 */
function connectAndInspect(
  address: string,
  servername: string,
  port: number,
  timeout: number,
  rejectUnauthorized: boolean,
): Promise<ConnectOutcome> {
  return new Promise((resolve) => {
    const start = now();
    let settled = false;

    const socket = tls.connect({
      host: address,
      servername,
      port,
      rejectUnauthorized,
      // Request the full chain so `getPeerCertificate` returns issuer data.
      timeout,
    });

    /** Resolve exactly once and tear down the socket. */
    const finish = (outcome: ConnectOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(outcome);
    };

    socket.once('secureConnect', () => {
      const handshakeTime = elapsedMs(start);
      const cert = socket.getPeerCertificate(false);
      const authorized = socket.authorized;
      const authorizationError = socket.authorizationError
        ? String(socket.authorizationError)
        : null;

      if (!cert || Object.keys(cert).length === 0) {
        finish({
          kind: 'error',
          error: 'No certificate presented by the server',
          handshakeTime,
        });
        return;
      }

      finish({
        kind: 'ok',
        cert,
        authorized,
        authorizationError,
        handshakeTime,
      });
    });

    socket.once('timeout', () => {
      finish({
        kind: 'error',
        error: 'TLS handshake timed out',
        handshakeTime: elapsedMs(start),
      });
    });

    socket.once('error', (err: Error) => {
      finish({
        kind: 'error',
        error: extractMessage(err),
        handshakeTime: elapsedMs(start),
      });
    });
  });
}

/**
 * Build an {@link SslResult} from a successful connection outcome.
 *
 * @param outcome - A successful ('ok') connect outcome.
 * @param trusted - Whether the strict (verified) handshake succeeded.
 * @param servername - The hostname requested, for mismatch reporting.
 * @param strictError - The error from the strict pass, if any.
 * @returns A populated {@link SslResult}.
 */
function buildResult(
  outcome: Extract<ConnectOutcome, { kind: 'ok' }>,
  trusted: boolean,
  servername: string,
  strictError?: string,
): SslResult {
  const cert = outcome.cert;
  const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
  const expires =
    validTo && !Number.isNaN(validTo.getTime())
      ? formatDate(validTo)
      : null;
  const daysRemaining =
    validTo && !Number.isNaN(validTo.getTime())
      ? Math.floor((validTo.getTime() - Date.now()) / MS_PER_DAY)
      : null;

  const notExpired = daysRemaining !== null && daysRemaining >= 0;
  const hostnameValid = certMatchesHost(cert, servername);
  const valid = trusted && notExpired && hostnameValid;

  return {
    checked: true,
    valid,
    expires,
    daysRemaining,
    hostnameValid,
    issuer: extractIssuer(cert),
    handshakeTime: outcome.handshakeTime,
    error: valid ? null : (strictError ?? sslInvalidReason(notExpired, hostnameValid, trusted)),
  };
}

/**
 * Produce a human-readable reason for an invalid certificate.
 */
function sslInvalidReason(
  notExpired: boolean,
  hostnameValid: boolean,
  trusted: boolean,
): string {
  if (!notExpired) {
    return 'Certificate has expired';
  }
  if (!hostnameValid) {
    return 'Certificate hostname does not match';
  }
  if (!trusted) {
    return 'Certificate is not trusted';
  }
  return 'Certificate is invalid';
}

/**
 * Check whether a certificate's subject/SAN covers the requested hostname.
 *
 * Supports exact matches and single-level wildcard certificates
 * (`*.example.com`).
 *
 * @param cert - The peer certificate.
 * @param host - The requested hostname.
 * @returns True if the hostname is covered by the certificate.
 */
function certMatchesHost(cert: tls.PeerCertificate, host: string): boolean {
  const names = collectCertNames(cert);
  const lowerHost = host.toLowerCase();
  return names.some((name) => matchesName(lowerHost, name.toLowerCase()));
}

/**
 * Collect all DNS names a certificate is valid for (CN + SAN entries).
 */
function collectCertNames(cert: tls.PeerCertificate): string[] {
  const names: string[] = [];
  const cn = cert.subject?.CN;
  if (cn) {
    names.push(...toStringArray(cn));
  }
  if (cert.subjectaltname) {
    for (const entry of cert.subjectaltname.split(',')) {
      const trimmed = entry.trim();
      if (trimmed.startsWith('DNS:')) {
        names.push(trimmed.slice(4));
      }
    }
  }
  return names;
}

/**
 * Match a hostname against a certificate name, supporting a leading wildcard.
 */
function matchesName(host: string, pattern: string): boolean {
  if (pattern === host) {
    return true;
  }
  if (pattern.startsWith('*.')) {
    const patternBase = pattern.slice(2);
    const dotIndex = host.indexOf('.');
    if (dotIndex === -1) {
      return false;
    }
    // A wildcard matches exactly one label to the left.
    return host.slice(dotIndex + 1) === patternBase;
  }
  return false;
}

/**
 * Extract a readable issuer name from a certificate.
 */
function extractIssuer(cert: tls.PeerCertificate): string | null {
  const org = cert.issuer?.O;
  if (org) {
    return toStringArray(org)[0] ?? null;
  }
  const cn = cert.issuer?.CN;
  if (cn) {
    return toStringArray(cn)[0] ?? null;
  }
  return null;
}

/**
 * Normalize a certificate field that may be a string or an array of strings
 * into a string array.
 */
function toStringArray(value: string | string[]): string[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Format a Date as an ISO date string (YYYY-MM-DD) in UTC.
 */
function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
