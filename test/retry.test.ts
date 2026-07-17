/**
 * Unit tests for the retry / backoff utilities.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  withRetry,
  computeBackoff,
  isTransientError,
} from '../src/utils/retry.js';

test('computeBackoff grows exponentially and is capped', () => {
  const d0 = computeBackoff(0, 100, 5000);
  const d1 = computeBackoff(1, 100, 5000);
  const d2 = computeBackoff(2, 100, 5000);
  // Each step should be within [0.5x, 1.0x] of the exponential window.
  assert.ok(d0 >= 50 && d0 <= 100, `d0=${d0}`);
  assert.ok(d1 >= 100 && d1 <= 200, `d1=${d1}`);
  assert.ok(d2 >= 200 && d2 <= 400, `d2=${d2}`);
  // Cap is respected.
  assert.ok(computeBackoff(20, 100, 5000) <= 5000);
});

test('isTransientError identifies retryable codes', () => {
  assert.equal(isTransientError({ code: 'ETIMEDOUT' }), true);
  assert.equal(isTransientError({ code: 'ECONNRESET' }), true);
  assert.equal(isTransientError({ code: 'ECONNREFUSED' }), false);
  assert.equal(isTransientError({ code: 'ENOTFOUND' }), false);
});

test('withRetry succeeds on the first try without delay', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      return 'ok';
    },
    { retries: 3, baseDelay: 1, maxDelay: 10 },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});

test('withRetry retries transient errors up to the limit', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        const err = new Error('boom') as Error & { code: string };
        err.code = 'ETIMEDOUT';
        throw err;
      },
      { retries: 2, baseDelay: 1, maxDelay: 5 },
    ),
  );
  // 1 initial + 2 retries = 3 attempts.
  assert.equal(calls, 3);
});

test('withRetry does not retry non-transient errors', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        const err = new Error('refused') as Error & { code: string };
        err.code = 'ECONNREFUSED';
        throw err;
      },
      { retries: 3, baseDelay: 1, maxDelay: 5 },
    ),
  );
  assert.equal(calls, 1);
});

test('withRetry eventually succeeds after transient failures', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('temp') as Error & { code: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      return 'recovered';
    },
    { retries: 5, baseDelay: 1, maxDelay: 5 },
  );
  assert.equal(result, 'recovered');
  assert.equal(calls, 3);
});
