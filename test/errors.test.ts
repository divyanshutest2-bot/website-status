/**
 * Unit tests for error normalization.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeError, extractErrorCode } from '../src/utils/errors.js';

/** Build an Error carrying a `code` property. */
function coded(code: string, message = 'err'): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}

test('DNS errors normalize to DNS_RESOLUTION_FAILED', () => {
  assert.equal(normalizeError(coded('ENOTFOUND')).code, 'DNS_RESOLUTION_FAILED');
  assert.equal(normalizeError(coded('EAI_AGAIN')).code, 'DNS_RESOLUTION_FAILED');
});

test('connection refused normalizes correctly', () => {
  assert.equal(normalizeError(coded('ECONNREFUSED')).code, 'CONNECTION_REFUSED');
});

test('timeouts normalize to CONNECTION_TIMEOUT', () => {
  assert.equal(normalizeError(coded('ETIMEDOUT')).code, 'CONNECTION_TIMEOUT');
  assert.equal(
    normalizeError(coded('UND_ERR_CONNECT_TIMEOUT')).code,
    'CONNECTION_TIMEOUT',
  );
});

test('network unreachable normalizes correctly', () => {
  assert.equal(normalizeError(coded('ENETUNREACH')).code, 'NETWORK_UNREACHABLE');
  assert.equal(normalizeError(coded('EHOSTUNREACH')).code, 'NETWORK_UNREACHABLE');
});

test('ECONNRESET and socket hang up normalize correctly', () => {
  assert.equal(normalizeError(coded('ECONNRESET')).code, 'ECONNRESET');
  assert.equal(
    normalizeError(new Error('socket hang up')).code,
    'SOCKET_HANG_UP',
  );
});

test('TLS/SSL messages normalize to SSL_HANDSHAKE_FAILED', () => {
  assert.equal(
    normalizeError(new Error('certificate has expired')).code,
    'SSL_HANDSHAKE_FAILED',
  );
  assert.equal(normalizeError(coded('ERR_TLS_CERT_ALTNAME_INVALID')).code, 'SSL_HANDSHAKE_FAILED');
});

test('AbortError normalizes to a timeout', () => {
  const abort = new Error('Aborted');
  abort.name = 'AbortError';
  assert.equal(normalizeError(abort).code, 'CONNECTION_TIMEOUT');
});

test('extractErrorCode unwraps a cause chain', () => {
  const inner = coded('ECONNRESET');
  const outer = new Error('fetch failed') as Error & { cause: unknown };
  outer.cause = inner;
  assert.equal(extractErrorCode(outer), 'ECONNRESET');
});

test('extractErrorCode unwraps an AggregateError', () => {
  const agg = new AggregateError([coded('ECONNREFUSED')], 'all failed');
  assert.equal(extractErrorCode(agg), 'ECONNREFUSED');
});

test('unknown errors normalize to REQUEST_FAILED', () => {
  assert.equal(normalizeError(new Error('mystery')).code, 'REQUEST_FAILED');
});
