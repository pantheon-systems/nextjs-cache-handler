import { createLogger } from './logger.js';
import { setTagRevalidation } from './tags-manifest.js';
import { getErrorStatusCode, type BucketRef } from './gcs-json-object.js';
import { GcsRevalidationStore } from '../stores/gcs.js';
import {
  isRevalidation,
  type RevalidationStore,
  type SharedRevalidation,
  type SharedRevalidationMap,
} from '../stores/types.js';

export type { SharedRevalidation, SharedRevalidationMap } from '../stores/types.js';

const log = createLogger('SharedRevalidations');

export const DEFAULT_TAGS_REFRESH_INTERVAL_MS = 1000;

/** Refresh interval from CACHE_TAGS_REFRESH_INTERVAL_MS (minimum 100ms). */
export function resolveTagsRefreshIntervalMs(
  raw: string | undefined = process.env.CACHE_TAGS_REFRESH_INTERVAL_MS
): number {
  const parsed = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(parsed) ? Math.max(100, Math.floor(parsed)) : DEFAULT_TAGS_REFRESH_INTERVAL_MS;
}

export const DEFAULT_REVALIDATIONS_MAX_AGE_DAYS = 31;
/** Pantheon's cache buckets delete objects this many days after creation. */
export const BUCKET_LIFECYCLE_DAYS = 30;

const maxAgeWarnings = new Set<string>();

function warnMaxAgeOnce(key: string, message: string): void {
  if (!maxAgeWarnings.has(key)) {
    maxAgeWarnings.add(key);
    log.warn(message);
  }
}

/**
 * Days keys mode keeps a revalidation, from CACHE_REVALIDATIONS_MAX_AGE_DAYS.
 * Warns once per process when it is not a positive number, or is not more
 * than the bucket's lifecycle age.
 */
export function resolveRevalidationsMaxAgeDays(
  raw: string | undefined = process.env.CACHE_REVALIDATIONS_MAX_AGE_DAYS
): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_REVALIDATIONS_MAX_AGE_DAYS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    warnMaxAgeOnce(
      `invalid:${raw}`,
      `CACHE_REVALIDATIONS_MAX_AGE_DAYS=${JSON.stringify(raw)} is not a positive number of days; ` +
        `using ${DEFAULT_REVALIDATIONS_MAX_AGE_DAYS}`
    );
    return DEFAULT_REVALIDATIONS_MAX_AGE_DAYS;
  }
  if (parsed <= BUCKET_LIFECYCLE_DAYS) {
    warnMaxAgeOnce(
      `short:${raw}`,
      `CACHE_REVALIDATIONS_MAX_AGE_DAYS=${parsed} is not more than the cache bucket's ` +
        `${BUCKET_LIFECYCLE_DAYS}-day lifecycle: in keys mode a deploy can prune a revalidation while a fetch ` +
        `entry cached before it is still stored, and that entry is then served again`
    );
  }
  return parsed;
}

export interface SharedRevalidationsConfig {
  refreshIntervalMs?: number;
  /** How long record() keeps retrying a failed write. Default 5000ms. */
  recordTimeoutMs?: number;
  /**
   * How long a write waits so near-simultaneous revalidations share it.
   * Default 250ms.
   */
  batchWindowMs?: number;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Tag revalidations shared by every instance through a RevalidationStore,
 * applied to Next's process-wide tagsManifest. Next and the handlers check
 * route and fetch entries against that manifest, which otherwise only knows
 * the revalidations this process made.
 */
export class SharedRevalidations {
  readonly refreshIntervalMs: number;
  private readonly store: RevalidationStore;
  private readonly recordTimeoutMs: number;
  private readonly batchWindowMs: number;
  private storedCallbacks: { tags: string[]; callback: () => void }[] = [];
  private readonly known = new Map<string, SharedRevalidation>();
  private readonly unwritten = new Map<string, SharedRevalidation>();
  private version = 0;
  private writtenVersion = 0;
  private writing: Promise<boolean> | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshStartedAt = 0;
  /** The current streak of reads that took longer than a cache read waits. */
  private slowRefreshes = 0;
  private readsServedWithout = 0;
  private lastSlowRefresh: Promise<void> | null = null;
  private nextRefreshAt = 0;
  private lastStoreVersion: string | number | null = null;
  private refreshFailing = false;
  private loaded = false;
  private onLearnedListener: ((tags: string[]) => Promise<void>) | null = null;

  /** Revalidations in `store`. */
  constructor(store: RevalidationStore, config?: SharedRevalidationsConfig);
  /** Revalidations in the GCS object `key`. */
  constructor(bucket: BucketRef, key: string, config?: SharedRevalidationsConfig);
  constructor(
    source: RevalidationStore | BucketRef,
    keyOrConfig?: string | SharedRevalidationsConfig,
    gcsConfig: SharedRevalidationsConfig = {}
  ) {
    let config: SharedRevalidationsConfig;
    if (typeof keyOrConfig === 'string') {
      this.store = new GcsRevalidationStore(source as BucketRef, keyOrConfig);
      config = gcsConfig;
    } else {
      this.store = source as RevalidationStore;
      config = keyOrConfig ?? {};
    }
    this.refreshIntervalMs = config.refreshIntervalMs ?? resolveTagsRefreshIntervalMs();
    this.recordTimeoutMs = config.recordTimeoutMs ?? 5000;
    this.batchWindowMs = config.batchWindowMs ?? 250;
  }

  /**
   * Set, once per process, what to do with tags another instance revalidated
   * after this process first read the store: this process may have served
   * their old entries until it learned of them. Later calls are ignored.
   */
  setOnLearned(listener: (tags: string[]) => Promise<void>): void {
    this.onLearnedListener ??= listener;
  }

  /** Whether revalidations are waiting to be stored (an earlier record() gave up). */
  get hasUnwritten(): boolean {
    return this.unwritten.size > 0;
  }

  /**
   * Run `callback` once all of `tags` are stored: now if they already are,
   * otherwise after the retry that stores them.
   */
  whenStored(tags: string[], callback: () => void): void {
    if (tags.some((tag) => this.unwritten.has(tag))) {
      this.storedCallbacks.push({ tags, callback });
    } else {
      callback();
    }
  }

  /**
   * Publish revalidations and wait until they are stored, so another instance
   * reading after this resolves sees them. Returns false if the write kept
   * failing until the timeout; the entries are retried on later calls.
   */
  async record(entries: SharedRevalidationMap): Promise<boolean> {
    this.learn(entries);
    for (const [tag, entry] of Object.entries(entries)) {
      this.unwritten.set(tag, entry);
    }
    const mine = ++this.version;
    const deadline = Date.now() + this.recordTimeoutMs;

    while (this.writtenVersion < mine) {
      // The window lets revalidations from the same moment (Next calls once per
      // cacheLife profile, in parallel) and from other requests share a write.
      this.writing ??= delay(this.batchWindowMs)
        .then(() => this.writeOnce())
        .finally(() => {
          this.writing = null;
        });
      if (await this.writing) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // Retry callers pass no entries; name every tag still waiting.
        log.warn(
          `Could not store revalidation of ${[...this.unwritten.keys()].join(', ')}; it is retried on later cache ` +
            `reads, and until it is stored other instances may serve stale entries`
        );
        return false;
      }
      // The object takes about one write per second.
      await delay(Math.min(remaining, 1000 + Math.random() * 500));
    }
    return true;
  }

  /** Load revalidations from other instances, at most once per interval unless forced. */
  async refresh(force = false): Promise<void> {
    await this.startRefresh(force);
  }

  /**
   * refresh() for a cache read, which waits at most `maxWaitMs` from when the
   * in-flight read of the object started. Reads that arrive during a slow read
   * share its deadline instead of each waiting the full time. Returns false if
   * the caller should go ahead with the revalidations it already knows.
   */
  async refreshWithin(maxWaitMs: number): Promise<boolean> {
    const pending = this.startRefresh(false);
    if (!pending) {
      return true;
    }
    const remaining = this.refreshStartedAt + maxWaitMs - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome =
      remaining <= 0
        ? 'timeout'
        : await Promise.race([
            pending.then(() => 'done' as const),
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), remaining);
            }),
          ]);
    clearTimeout(timer);

    if (outcome === 'timeout') {
      this.noteSlowRefresh(pending, maxWaitMs);
      return false;
    }
    // A read that failed fast also resolves; recovery is logged once one succeeds.
    if (this.slowRefreshes > 0 && !this.refreshFailing) {
      log.warn(
        `Reading revalidations from other instances recovered after ${this.slowRefreshes} slow read(s); ` +
          `${this.readsServedWithout} cache read(s) were served without them`
      );
      this.slowRefreshes = 0;
      this.readsServedWithout = 0;
      this.lastSlowRefresh = null;
    }
    return true;
  }

  /** The in-flight read of the object, starting one if the interval has passed (or `force`); null if none is due. */
  private startRefresh(force: boolean): Promise<void> | null {
    if (!force && Date.now() < this.nextRefreshAt) {
      return null;
    }
    if (!this.refreshing) {
      this.refreshStartedAt = Date.now();
      // The retry runs here, not in the callers, so it still runs when every
      // cache read waiting on a slow read has gone ahead without it.
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
        this.retryUnwritten();
      });
    }
    return this.refreshing;
  }

  /** One warning per streak of slow reads; the recovery message carries the counts. */
  private noteSlowRefresh(pending: Promise<void>, maxWaitMs: number): void {
    this.readsServedWithout++;
    if (pending === this.lastSlowRefresh) {
      return;
    }
    this.lastSlowRefresh = pending;
    if (++this.slowRefreshes === 1) {
      log.warn(
        `Revalidations from other instances took over ${maxWaitMs}ms to read; serving without them ` +
          `until a read completes in time`
      );
    }
  }

  private retryUnwritten(): void {
    if (this.unwritten.size > 0 && !this.writing) {
      // Retry entries an earlier record() gave up on.
      this.record({}).catch(() => {});
    }
  }

  /**
   * Remove stored revalidations older than `cutoff`, after `beforeRemove`, if
   * given, has handled what they still affect (`beforeRemove` receives their
   * tags; if `beforeRemove` throws, the revalidations are not removed).
   * Removing last means a reader that has not seen the outcome of
   * `beforeRemove` still sees the revalidation. Safe to run from several
   * instances at once. Returns the number of revalidations removed.
   */
  async prune(cutoff: number, beforeRemove?: (tags: string[]) => Promise<void>): Promise<number> {
    const { revalidations: initial } = await this.store.load();
    const stale = Object.entries(initial)
      .filter(([, entry]) => !isRevalidation(entry) || entry.at < cutoff)
      .map(([tag]) => tag);
    if (stale.length === 0) {
      return 0;
    }

    await beforeRemove?.(stale);

    // The store keeps a tag revalidated again since the read above.
    const removed = await this.store.prune(cutoff, stale);
    if (removed > 0) {
      log.info(`Pruned ${removed} revalidation(s) older than ${new Date(cutoff).toISOString()}`);
    }
    return removed;
  }

  /** Revalidations known to this process (after a refresh, every instance's). */
  get(tag: string): SharedRevalidation | undefined {
    return this.known.get(tag);
  }

  private async doRefresh(): Promise<void> {
    this.nextRefreshAt = Date.now() + this.refreshIntervalMs;
    try {
      const version = await this.store.version();
      if (version === null) {
        this.loaded = true;
        return;
      }
      if (version === this.lastStoreVersion) {
        return;
      }

      const { revalidations, version: readVersion } = await this.store.load();
      // Started inside the request whose cache read refreshed, which has CPU.
      // Not awaited: cache reads wait on this refresh (refreshWithin), and a
      // CDN purge must neither hold them up nor count as a slow read.
      void this.notifyLearned(this.learnFromStore(revalidations));
      this.lastStoreVersion = readVersion;
      if (this.refreshFailing) {
        log.warn('Reading shared revalidations recovered');
        this.refreshFailing = false;
      }
    } catch (error) {
      if (!this.refreshFailing) {
        log.warn(
          'Error reading shared revalidations; new revalidations from other instances are not applied until a ' +
            'read succeeds:',
          error
        );
        this.refreshFailing = true;
      }
    }
  }

  private async writeOnce(): Promise<boolean> {
    const snapshotVersion = this.version;
    const batch = new Map(this.unwritten);
    try {
      await this.store.record(Object.fromEntries(batch), (stored) => {
        // Not awaited: this write holds up a revalidation's response.
        void this.notifyLearned(this.learnFromStore(stored));
      });

      for (const [tag, entry] of batch) {
        if (this.unwritten.get(tag) === entry) {
          this.unwritten.delete(tag);
        }
      }
      this.writtenVersion = Math.max(this.writtenVersion, snapshotVersion);
      this.runStoredCallbacks();
      return true;
    } catch (error) {
      const code = getErrorStatusCode(error);
      log.debug(`Writing shared revalidations failed (${code === 429 ? 'rate limited (429)' : (code ?? 'error')})`);
      return false;
    }
  }

  private runStoredCallbacks(): void {
    const ready = this.storedCallbacks.filter(({ tags }) => !tags.some((tag) => this.unwritten.has(tag)));
    this.storedCallbacks = this.storedCallbacks.filter((entry) => !ready.includes(entry));
    for (const { callback } of ready) {
      try {
        callback();
      } catch (error) {
        log.error('Error after storing revalidations:', error);
      }
    }
  }

  /**
   * Learn what the store holds. Returns the tags that are new to this process,
   * except on its first read, before which it served nothing from the cache.
   */
  private learnFromStore(stored: SharedRevalidationMap): string[] {
    const learned = this.learn(stored);
    const firstRead = !this.loaded;
    this.loaded = true;
    return firstRead ? [] : learned;
  }

  /** Never rejects: a failing listener is logged here, so callers can leave this unawaited. */
  private async notifyLearned(tags: string[]): Promise<void> {
    if (tags.length === 0 || !this.onLearnedListener) {
      return;
    }
    try {
      await this.onLearnedListener(tags);
    } catch (error) {
      log.error(`Error handling revalidations of ${tags.join(', ')} from another instance:`, error);
    }
  }

  /** Keep the latest revalidation per tag and mirror it into tagsManifest. Returns the tags that changed. */
  private learn(entries: SharedRevalidationMap): string[] {
    const changed: string[] = [];
    for (const [tag, entry] of Object.entries(entries)) {
      const current = this.known.get(tag);
      if (!isRevalidation(entry) || (current && current.at >= entry.at)) {
        continue;
      }
      this.known.set(tag, entry);
      setTagRevalidation(tag, {
        ...(entry.stale !== undefined ? { stale: entry.stale } : {}),
        ...(entry.expired !== undefined ? { expired: entry.expired } : {}),
      });
      changed.push(tag);
    }
    return changed;
  }
}

// Keyed by `bucket/object` for GCS, or by the store itself.
const stores = new Map<string | RevalidationStore, SharedRevalidations>();

/** One instance per (bucket, object) per process; handlers are constructed per request. */
export function getSharedRevalidations(bucketName: string, bucket: BucketRef, key: string): SharedRevalidations {
  return getOrCreate(`${bucketName}/${key}`, () => new SharedRevalidations(bucket, key));
}

/** One instance per store per process, for a store a handler was given. */
export function getSharedRevalidationsFor(store: RevalidationStore): SharedRevalidations {
  return getOrCreate(store, () => new SharedRevalidations(store));
}

function getOrCreate(id: string | RevalidationStore, create: () => SharedRevalidations): SharedRevalidations {
  let shared = stores.get(id);
  if (!shared) {
    shared = create();
    stores.set(id, shared);
  }
  return shared;
}

/**
 * Store revalidations an earlier record() gave up on, for shutdown. Returns
 * whether every store has nothing left to write.
 */
export async function flushSharedRevalidations(timeoutMs: number): Promise<boolean> {
  const pending = [...stores.values()].filter((store) => store.hasUnwritten);
  const deadline = Date.now() + timeoutMs;
  await Promise.all(
    pending.map(async (store) => {
      while (store.hasUnwritten && Date.now() < deadline) {
        await store.record({});
      }
    })
  );
  return pending.every((store) => !store.hasUnwritten);
}

/** @internal Test hook. */
export function resetSharedRevalidationsForTests(): void {
  stores.clear();
  maxAgeWarnings.clear();
}
