/**
 * Unit tests for the downtime store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DowntimeStore } from '../src/api/downtime-store.js';

/** Create a store backed by a unique temp file, plus a cleanup function. */
async function tempStore(): Promise<{ store: DowntimeStore; cleanup: () => Promise<void> }> {
  const unique = process.hrtime.bigint().toString();
  const file = path.join(os.tmpdir(), `downtime-test-${process.pid}-${unique}.json`);
  const store = new DowntimeStore(file);
  return {
    store,
    cleanup: async () => {
      await fs.rm(file, { force: true });
    },
  };
}

const URL = 'https://example.com/';

test('a first DOWN check starts an outage from checkedAt', async () => {
  const { store, cleanup } = await tempStore();
  try {
    const checkedAt = '2026-07-17T10:00:00.000Z';
    const now = Date.parse(checkedAt) + 30_000; // 30s later
    const info = await store.record(URL, 'DOWN', checkedAt, now);
    assert.equal(info.downSince, checkedAt);
    assert.equal(info.downtimeSeconds, 30);
    assert.equal(store.hasOutage(URL), true);
  } finally {
    await cleanup();
  }
});

test('the outage start is preserved across subsequent DOWN checks', async () => {
  const { store, cleanup } = await tempStore();
  try {
    const first = '2026-07-17T10:00:00.000Z';
    await store.record(URL, 'DOWN', first, Date.parse(first));

    // A later check, with a different checkedAt, must keep the ORIGINAL start.
    const later = '2026-07-17T10:05:00.000Z';
    const now = Date.parse(later) + 10_000;
    const info = await store.record(URL, 'DOWN', later, now);

    assert.equal(info.downSince, first);
    assert.equal(info.downtimeSeconds, 5 * 60 + 10);
  } finally {
    await cleanup();
  }
});

test('coming back UP clears the outage', async () => {
  const { store, cleanup } = await tempStore();
  try {
    await store.record(URL, 'DOWN', '2026-07-17T10:00:00.000Z');
    assert.equal(store.hasOutage(URL), true);

    const info = await store.record(URL, 'UP', '2026-07-17T10:01:00.000Z');
    assert.equal(info.downSince, null);
    assert.equal(info.downtimeSeconds, null);
    assert.equal(store.hasOutage(URL), false);
  } finally {
    await cleanup();
  }
});

test('WARNING is treated as reachable and clears any outage', async () => {
  const { store, cleanup } = await tempStore();
  try {
    await store.record(URL, 'DOWN', '2026-07-17T10:00:00.000Z');
    const info = await store.record(URL, 'WARNING', '2026-07-17T10:01:00.000Z');
    assert.equal(info.downSince, null);
    assert.equal(store.hasOutage(URL), false);
  } finally {
    await cleanup();
  }
});

test('a fresh outage starts after recovery', async () => {
  const { store, cleanup } = await tempStore();
  try {
    await store.record(URL, 'DOWN', '2026-07-17T10:00:00.000Z');
    await store.record(URL, 'UP', '2026-07-17T10:01:00.000Z');

    const secondOutage = '2026-07-17T11:00:00.000Z';
    const info = await store.record(URL, 'DOWN', secondOutage, Date.parse(secondOutage));
    assert.equal(info.downSince, secondOutage);
    assert.equal(info.downtimeSeconds, 0);
  } finally {
    await cleanup();
  }
});

test('state persists across store instances (survives restart)', async () => {
  const { store, cleanup } = await tempStore();
  try {
    const start = '2026-07-17T10:00:00.000Z';
    await store.record(URL, 'DOWN', start, Date.parse(start));
    // Allow the queued async write to flush.
    await new Promise((r) => setTimeout(r, 50));

    // A brand-new instance pointed at the same file should see the outage.
    const reopened = new DowntimeStore(store.filePath);
    const now = Date.parse(start) + 120_000;
    const info = await reopened.record(URL, 'DOWN', '2026-07-17T10:10:00.000Z', now);
    assert.equal(info.downSince, start);
    assert.equal(info.downtimeSeconds, 120);
  } finally {
    await cleanup();
  }
});

test('downtimeSeconds is never negative', async () => {
  const { store, cleanup } = await tempStore();
  try {
    const start = '2026-07-17T10:00:00.000Z';
    // `now` earlier than the start (clock skew) must clamp to 0, not go negative.
    const info = await store.record(URL, 'DOWN', start, Date.parse(start) - 5000);
    assert.equal(info.downtimeSeconds, 0);
  } finally {
    await cleanup();
  }
});
