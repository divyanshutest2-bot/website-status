/**
 * Downtime tracking store.
 *
 * Persists, per URL, the timestamp of the first failed check of the current
 * outage. This lets the API report how long a site has been continuously down
 * across repeated checks, and survives process restarts via a small JSON file.
 *
 * The store is intentionally dependency-free: it uses only the Node `fs` module
 * and an in-memory cache, matching the project's "no heavy libraries" goal.
 *
 * @module api/downtime-store
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DowntimeInfo, SiteStatus } from '../types/index.js';

/** The on-disk shape: a map of URL → first-failed ISO timestamp. */
type PersistedState = Record<string, string>;

/**
 * A small persistent key/value store recording the start of each URL's current
 * outage.
 */
export class DowntimeStore {
  /** In-memory mirror of the persisted state, keyed by normalized URL. */
  private readonly outages = new Map<string, string>();

  /** Absolute path to the JSON file backing the store. */
  readonly filePath: string;

  /** Whether {@link load} has completed at least once. */
  private loaded = false;

  /** Serializes writes so concurrent checks cannot corrupt the file. */
  private writeChain: Promise<void> = Promise.resolve();

  /**
   * @param filePath - Path to the JSON file used for persistence. Defaults to
   *        `.downtime-state.json` in the current working directory.
   */
  constructor(filePath?: string) {
    this.filePath = path.resolve(filePath ?? '.downtime-state.json');
  }

  /**
   * Load persisted state from disk into memory. Safe to call repeatedly; the
   * file is only read once. A missing or malformed file is treated as empty.
   */
  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed && typeof parsed === 'object') {
        for (const [url, since] of Object.entries(parsed)) {
          if (typeof since === 'string' && !Number.isNaN(Date.parse(since))) {
            this.outages.set(url, since);
          }
        }
      }
    } catch {
      // No file yet, or unreadable/corrupt — start from an empty state.
    } finally {
      this.loaded = true;
    }
  }

  /**
   * Record the outcome of a check and return the resulting downtime info.
   *
   * - If the site is DOWN and no outage is recorded, this starts one using
   *   `checkedAt` as the first-failed timestamp.
   * - If the site is DOWN and an outage already exists, the existing start is
   *   preserved and the elapsed downtime is computed relative to `now`.
   * - If the site is UP or WARNING, any recorded outage is cleared (the site is
   *   considered reachable), and null downtime is returned.
   *
   * @param url - The normalized URL that was checked (used as the key).
   * @param status - The classification from the check.
   * @param checkedAt - ISO timestamp of when the check completed.
   * @param now - Current time in epoch milliseconds (injectable for testing).
   * @returns The {@link DowntimeInfo} to attach to the response.
   */
  async record(
    url: string,
    status: SiteStatus,
    checkedAt: string,
    now: number = Date.now(),
  ): Promise<DowntimeInfo> {
    await this.load();

    // Only a hard DOWN counts as an outage. WARNING means the server responded,
    // so the site is reachable and any prior outage should be cleared.
    if (status !== 'DOWN') {
      if (this.outages.delete(url)) {
        this.persist();
      }
      return { downSince: null, downtimeSeconds: null };
    }

    // The site is down. Start a new outage if none is active.
    let downSince = this.outages.get(url);
    if (!downSince) {
      downSince = checkedAt;
      this.outages.set(url, downSince);
      this.persist();
    }

    const startedMs = Date.parse(downSince);
    const elapsedSeconds = Number.isNaN(startedMs)
      ? 0
      : Math.max(0, Math.floor((now - startedMs) / 1000));

    return { downSince, downtimeSeconds: elapsedSeconds };
  }

  /**
   * Whether a URL currently has an active (recorded) outage. Primarily for tests
   * and diagnostics.
   *
   * @param url - The normalized URL.
   * @returns True if an outage is recorded for the URL.
   */
  hasOutage(url: string): boolean {
    return this.outages.has(url);
  }

  /**
   * Persist the in-memory state to disk. Writes are queued so overlapping calls
   * cannot interleave and corrupt the file. Failures are swallowed — downtime
   * tracking must never break a health check.
   */
  private persist(): void {
    const snapshot: PersistedState = Object.fromEntries(this.outages);
    this.writeChain = this.writeChain
      .then(() =>
        fs.writeFile(this.filePath, JSON.stringify(snapshot, null, 2), 'utf8'),
      )
      .catch(() => {
        // Ignore write errors (e.g. read-only FS); the in-memory state remains
        // authoritative for the lifetime of the process.
      });
  }
}
