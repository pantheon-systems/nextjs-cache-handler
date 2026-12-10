import { createLogger } from './logger.js';
import { setTagRevalidation } from './tags-manifest.js';
import {
  getErrorStatusCode,
  isNotFound,
  isPreconditionFailure,
  readJsonObject,
  writeJsonObject,
  type BucketRef,
} from './gcs-json-object.js';

const log = createLogger('SharedRevalidations');

/** A tag's revalidation, as Next's tagsManifest records it, plus when it happened. */
export interface SharedRevalidation {
  stale?: number;
  expired?: number;
  at: number;
}

export type SharedRevalidationMap = Record<string, SharedRevalidation>;

export const DEFAULT_TAGS_REFRESH_INTERVAL_MS = 1000;
const MAX_PRECONDITION_RETRIES = 5;

/** Refresh interval from CACHE_TAGS_REFRESH_INTERVAL_MS (minimum 100 ms). */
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
  /** How long record() keeps retrying a failed write. Default 5000 ms. */
  recordTimeoutMs?: number;
  /** How long a write waits so near-simultaneous revalidations share it. Default 250 ms. */
  batchWindowMs?: number;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Tag revalidations shared by every instance through one GCS object, applied
 * to Next's process-wide tagsManifest. Next and the handlers check route and
 * fetch entries against that manifest, which otherwise only knows the
 * revalidations this process made.
 */
export class SharedRevalidations {
  readonly refreshIntervalMs: number;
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
  private lastGeneration: string | number | null = null;
  private refreshFailing = false;
  private loaded = false;
  private onLearnedListener: ((tags: string[]) => Promise<void>) | null = null;

  constructor(
    private readonly bucket: BucketRef,
    private readonly key: string,
    config: SharedRevalidationsConfig = {}
  ) {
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
   * Run `callback` once none of `tags` is waiting to be stored: now if they
   * are stored, otherwise after the retry that stores them.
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
   * given, has handled what they still affect (it receives their tags; if it
   * throws, nothing is removed). Removing last means a reader that has not seen
   * the outcome of `beforeRemove` still sees the revalidation. Safe to run from
   * several instances at once. Returns the number of revalidations removed.
   */
  async prune(cutoff: number, beforeRemove?: (tags: string[]) => Promise<void>): Promise<number> {
    const { value: initial } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
    const stale = Object.entries(initial ?? {})
      .filter(([, entry]) => !isRevalidation(entry) || entry.at < cutoff)
      .map(([tag]) => tag);
    if (stale.length === 0) {
      return 0;
    }

    await beforeRemove?.(stale);

    for (let attempt = 0; ; attempt++) {
      const { value: stored, generation } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
      const kept: SharedRevalidationMap = {};
      let removed = 0;
      for (const [tag, entry] of Object.entries(stored ?? {})) {
        // A tag revalidated again since the first read is kept.
        if (stale.includes(tag) && (!isRevalidation(entry) || entry.at < cutoff)) {
          removed++;
        } else {
          kept[tag] = entry;
        }
      }
      if (removed === 0) {
        return 0;
      }
      try {
        await writeJsonObject(this.bucket, this.key, kept, generation);
        log.info(`Pruned ${removed} revalidation(s) older than ${new Date(cutoff).toISOString()}`);
        return removed;
      } catch (error) {
        if (isPreconditionFailure(error) && attempt < MAX_PRECONDITION_RETRIES) {
          continue;
        }
        throw error;
      }
    }
  }

  /** Revalidations known to this process (after a refresh, every instance's). */
  get(tag: string): SharedRevalidation | undefined {
    return this.known.get(tag);
  }

  private async doRefresh(): Promise<void> {
    this.nextRefreshAt = Date.now() + this.refreshIntervalMs;
    try {
      let generation: string | number;
      try {
        const [metadata] = await (await this.bucket).file(this.key).getMetadata();
        generation = metadata.generation ?? 0;
      } catch (error) {
        if (isNotFound(error)) {
          this.loaded = true;
          return;
        }
        throw error;
      }
      if (generation === this.lastGeneration) {
        return;
      }

      const { value, generation: readGeneration } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
      // Started inside the request whose cache read refreshed, which has CPU.
      // Not awaited: cache reads wait on this refresh (refreshWithin), and a
      // CDN purge must neither hold them up nor count as a slow read.
      void this.notifyLearned(this.learnFromStore(value));
      this.lastGeneration = readGeneration;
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
      for (let attempt = 0; ; attempt++) {
        const { value: stored, generation } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
        // Not awaited: this write holds up a revalidation's response.
        void this.notifyLearned(this.learnFromStore(stored));
        const merged: SharedRevalidationMap = { ...stored };
        let changed = false;
        for (const [tag, entry] of batch) {
          if (!isRevalidation(merged[tag]) || merged[tag].at < entry.at) {
            merged[tag] = entry;
            changed = true;
          }
        }
        if (!changed) {
          break;
        }
        try {
          await writeJsonObject(this.bucket, this.key, merged, generation);
          break;
        } catch (error) {
          if (isPreconditionFailure(error) && attempt < MAX_PRECONDITION_RETRIES) {
            continue;
          }
          throw error;
        }
      }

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
  private learnFromStore(stored: SharedRevalidationMap | null | undefined): string[] {
    const learned = stored ? this.learn(stored) : [];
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

/** Stored data is read back from GCS, so check its shape before trusting it. */
function isRevalidation(value: unknown): value is SharedRevalidation {
  return typeof value === 'object' && value !== null && typeof (value as SharedRevalidation).at === 'number';
}

const stores = new Map<string, SharedRevalidations>();

/** One store per (bucket, object) per process; handlers are constructed per request. */
export function getSharedRevalidations(bucketName: string, bucket: BucketRef, key: string): SharedRevalidations {
  const id = `${bucketName}/${key}`;
  let store = stores.get(id);
  if (!store) {
    store = new SharedRevalidations(bucket, key);
    stores.set(id, store);
  }
  return store;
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
