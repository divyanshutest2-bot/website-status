/**
 * Unit tests for the status classifier.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyStatus } from '../src/checker/status.js';
import type { HttpResult } from '../src/types/index.js';

/** Build a minimal successful HttpResult with a given status code. */
function httpWithStatus(status: number): HttpResult {
  return {
    ok: true,
    status,
    finalUrl: 'https://example.com/',
    redirects: 0,
    method: 'HEAD',
    headers: {},
    contentLength: null,
    ttfb: 10,
    responseTime: 20,
    error: null,
    errorCode: null,
  };
}

test('2xx codes classify as UP', () => {
  for (const code of [200, 201, 202, 204]) {
    assert.equal(classifyStatus(httpWithStatus(code)), 'UP', `status ${code}`);
  }
});

test('auth-gated 4xx (401, 403) classify as UP', () => {
  assert.equal(classifyStatus(httpWithStatus(401)), 'UP');
  assert.equal(classifyStatus(httpWithStatus(403)), 'UP');
});

test('terminal redirect codes classify as UP', () => {
  for (const code of [301, 302, 307, 308]) {
    assert.equal(classifyStatus(httpWithStatus(code)), 'UP', `status ${code}`);
  }
});

test('429 and 5xx classify as WARNING', () => {
  for (const code of [429, 500, 502, 503, 504]) {
    assert.equal(classifyStatus(httpWithStatus(code)), 'WARNING', `status ${code}`);
  }
});

test('other 4xx classify as WARNING', () => {
  assert.equal(classifyStatus(httpWithStatus(404)), 'WARNING');
  assert.equal(classifyStatus(httpWithStatus(410)), 'WARNING');
});

test('a transport failure classifies as DOWN', () => {
  const failed: HttpResult = {
    ok: false,
    status: null,
    finalUrl: 'https://example.com/',
    redirects: 0,
    method: 'HEAD',
    headers: {},
    contentLength: null,
    ttfb: null,
    responseTime: null,
    error: 'timed out',
    errorCode: 'CONNECTION_TIMEOUT',
  };
  assert.equal(classifyStatus(failed), 'DOWN');
});
