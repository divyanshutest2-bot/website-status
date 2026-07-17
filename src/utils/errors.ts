/**
 * Error normalization utilities.
 *
 * Maps the wide variety of low-level Node.js / OS error codes into the stable
 * {@link CheckerErrorCode} set, along with human-readable reasons.
 *
 * @module utils/errors
 */

import type { CheckerErrorCode } from '../types/index.js';

/**
 * A normalized error with a stable code and a human-readable message.
 */
export interface NormalizedError {
  code: CheckerErrorCode;
  message: string;
}

/**
 * Extract the OS/Node error code string from an unknown thrown value.
 *
 * Handles `Error` instances with a `code` property, `AggregateError`
 * (as thrown by `net.connect`/`fetch` on multi-address hosts), and the
 * `cause` chain used by the native fetch implementation (undici).
 *
 * @param err - The thrown value.
 * @returns The most specific error code string found, or null.
 */
export function extractErrorCode(err: unknown): string | null {
  if (err === null || typeof err !== 'object') {
    return null;
  }

  const record = err as Record<string, unknown>;

  // AggregateError aggregates per-address failures; inspect the first.
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    const inner = extractErrorCode(record.errors[0]);
    if (inner) {
      return inner;
    }
  }

  if (typeof record.code === 'string') {
    return record.code;
  }

  // undici wraps the real network error in `cause`.
  if (record.cause && record.cause !== err) {
    return extractErrorCode(record.cause);
  }

  return null;
}

/**
 * Extract a human-readable message from an unknown thrown value.
 *
 * @param err - The thrown value.
 * @returns A best-effort message string.
 */
export function extractMessage(err: unknown): string {
  if (err instanceof Error) {
    // Prefer the underlying cause's message when present and more specific.
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) {
      return cause.message;
    }
    return err.message;
  }
  return String(err);
}

/**
 * Map a raw OS/Node error code (and optional context) to a normalized error.
 *
 * @param err - The original thrown value.
 * @returns A {@link NormalizedError} with a stable code and message.
 */
export function normalizeError(err: unknown): NormalizedError {
  const rawCode = extractErrorCode(err);
  const rawMessage = extractMessage(err);

  // AbortError is used both for our own timeouts and for user cancellation.
  if (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  ) {
    return {
      code: 'CONNECTION_TIMEOUT',
      message: 'The request timed out',
    };
  }

  switch (rawCode) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'EAI_FAIL':
      return {
        code: 'DNS_RESOLUTION_FAILED',
        message: 'DNS resolution failed',
      };

    case 'ECONNREFUSED':
      return {
        code: 'CONNECTION_REFUSED',
        message: 'The connection was refused by the server',
      };

    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      return {
        code: 'CONNECTION_TIMEOUT',
        message: 'The connection timed out',
      };

    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
    case 'ENETDOWN':
      return {
        code: 'NETWORK_UNREACHABLE',
        message: 'The network or host is unreachable',
      };

    case 'ECONNRESET':
      return {
        code: 'ECONNRESET',
        message: 'The connection was reset by the peer',
      };

    case 'EPIPE':
    case 'UND_ERR_SOCKET':
      return {
        code: 'SOCKET_HANG_UP',
        message: 'The socket hung up unexpectedly',
      };

    default:
      break;
  }

  // TLS/SSL failures surface via message content or specific codes.
  if (
    rawCode?.startsWith('ERR_TLS') ||
    rawCode?.startsWith('ERR_SSL') ||
    /certificate|self-signed|ssl|tls|handshake|CERT_/i.test(rawMessage)
  ) {
    return {
      code: 'SSL_HANDSHAKE_FAILED',
      message: rawMessage || 'The TLS handshake failed',
    };
  }

  if (/socket hang up/i.test(rawMessage)) {
    return {
      code: 'SOCKET_HANG_UP',
      message: 'The socket hung up unexpectedly',
    };
  }

  if (/redirect count exceeded|too many redirects/i.test(rawMessage)) {
    return {
      code: 'TOO_MANY_REDIRECTS',
      message: 'The maximum number of redirects was exceeded',
    };
  }

  return {
    code: 'REQUEST_FAILED',
    message: rawMessage || 'The request failed for an unknown reason',
  };
}
