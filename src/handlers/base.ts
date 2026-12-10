import type {
  CacheData,
  CacheEntryType,
  CacheHandlerParametersGet,
  CacheHandlerParametersSet,
  CacheHandlerParametersRevalidateTag,
  CacheHandlerValue,
  FileSystemCacheContext,
  Revalidate,
  SerializedCacheData,
} from '../types.js';
import { serializeForStorage, deserializeFromStorage } from '../utils/serialization.js';
import { getCacheGenerationId, isBuildPhase } from '../utils/build-detection.js';
import { createLogger, type Logger } from '../utils/logger.js';
import { loadBuildPrerenderTags, loadBuildTime, NORMALIZED_MTIME_BEFORE } from '../utils/build-prerender-tags.js';
import type { SharedRevalidationMap } from '../utils/shared-revalidations.js';
import { areTagsExpired, getTagRevalidation, nextChecksFetchTags, setTagRevalidation } from '../utils/tags-manifest.js';
import {
  isRecordingResponseTags,
  pagesRouterTags,
  recordResponseTags,
  tagsFromHeaders,
} from '../utils/surrogate-keys.js';
import { cacheKeyToPurgePath } from '../utils/route-paths.js';

// Process-wide, in-flight-or-finished build invalidation check (see initialize()).
let buildInvalidationPromise: Promise<void> | null = null;

// When the running build was first recorded in the shared build metadata, so
// every instance of a build agrees on it. Set by checkBuildInvalidation.
let buildRecordedAt: number | null = null;
const processStartedAt = Date.now();

// This process's generation, read once: the fallback is a fresh timestamp on
// every call, and route entries are stamped with it (see GcsCacheHandler).
let processGeneration: string | null = null;

/** Generation ID of the running build (build ID + deployment ID), or `fallback-<ms>` when unreadable. */
export function getProcessGeneration(): string {
  processGeneration ??= getCacheGenerationId();
  return processGeneration;
}

/** Whether `generation` is a fallback, unique to its process because the build ID could not be read. */
export function isFallbackGeneration(generation: string): boolean {
  return generation.startsWith('fallback-');
}

/** Entry kinds that Next.js's FileSystemCache drops when one of their tags has expired. */
const ROUTE_KINDS = new Set(['APP_PAGE', 'APP_ROUTE', 'PAGES']);

/**
 * Minimal shape of Next.js's built-in FileSystemCache that we delegate to for
 * reading build-time prerenders (see BaseCacheHandler.get).
 */
interface FileSystemCacheLike {
  get(key: string, ctx: unknown): Promise<CacheHandlerValue | null>;
}
type FileSystemCacheCtor = new (context: FileSystemCacheContext) => FileSystemCacheLike;

// Lazily-resolved Next.js FileSystemCache constructor. The module is CJS
// (`exports.default = FileSystemCache`); imported from ESM it surfaces as
// `mod.default.default`, but we probe every interop shape defensively. Loaded
// via dynamic import so it never lands in the edge bundle (Node-only path).
let fileSystemCacheCtorPromise: Promise<FileSystemCacheCtor | null> | null = null;
function loadFileSystemCacheCtor(): Promise<FileSystemCacheCtor | null> {
  if (!fileSystemCacheCtorPromise) {
    fileSystemCacheCtorPromise = import('next/dist/server/lib/incremental-cache/file-system-cache.js')
      .then((mod: unknown) => {
        const m = mod as { default?: { default?: FileSystemCacheCtor } & FileSystemCacheCtor } & FileSystemCacheCtor;
        return m?.default?.default ?? m?.default ?? m ?? null;
      })
      .catch(() => null);
  }
  return fileSystemCacheCtorPromise;
}

/**
 * Reset the build invalidation check flag.
 * Useful for testing purposes.
 * @internal
 */
export function resetBuildInvalidationCheck(): void {
  buildInvalidationPromise = null;
  processGeneration = null;
  buildRecordedAt = null;
}

export interface BuildMeta {
  buildId: string;
  timestamp: number;
  /** When the build's prerenders were written (see loadBuildTime); absent before 0.13.1. */
  builtAt?: number;
}

/**
 * Abstract base class for cache handlers.
 * Provides shared functionality for tag mapping, serialization, and build invalidation.
 */
export abstract class BaseCacheHandler {
  protected readonly context: FileSystemCacheContext;
  protected readonly handlerName: string;
  protected readonly log: Logger;

  // Read-through fallback to Next's built-in FileSystemCache for build-time
  // prerenders (lazily constructed on first miss). See getBuildPrerender.
  // Memoized as an in-flight PROMISE (not a boolean flag) so concurrent
  // callers racing on the first miss all await the same construction instead
  // of a second caller observing the "already initializing" flag and reading
  // the not-yet-assigned instance field as null (a false miss).
  private buildPrerenderFallbackPromise: Promise<FileSystemCacheLike | null> | null = null;

  // The in-flight initialize(), which get() and set() await, so a request is not served before a new
  // build's CDN purge is sent and (file handler) does not read a previous build's route entry before
  // the entry is deleted. The constructor can't await it. Cleared once awaited.
  private initPromise: Promise<void> | null = null;

  constructor(context: FileSystemCacheContext, handlerName: string) {
    this.context = context;
    this.handlerName = handlerName;
    this.log = createLogger(handlerName);

    // Only log during server runtime, not during build (too noisy with parallel workers)
    if (!isBuildPhase()) {
      this.log.info('Initializing cache handler');
    }
  }

  /**
   * Subclass constructors must assign the result of initialize() here
   * (`this.initPromise = this.initialize().catch(() => {})`) instead of
   * calling initialize() directly, so get()/set() below can await it.
   */
  protected setInitPromise(promise: Promise<void>): void {
    this.initPromise = promise;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
      this.initPromise = null;
    }
  }

  /**
   * Initialize the handler. Should be called after construction.
   * Handles build invalidation check and tags mapping initialization.
   */
  protected async initialize(): Promise<void> {
    await this.initializeTagsMapping();

    // Only check build invalidation once per process. Memoized as a promise
    // (not a flag set after the await) so handlers constructed concurrently on
    // a cold start all wait for the one check instead of each running it.
    // Skip during build phase to avoid race conditions with parallel workers
    if (!isBuildPhase()) {
      buildInvalidationPromise ??= this.checkBuildInvalidation().catch((error) => {
        buildInvalidationPromise = null; // let the next handler retry
        throw error;
      });
      await buildInvalidationPromise;
    }
  }

  // ============================================================================
  // Abstract methods to be implemented by subclasses
  // ============================================================================

  protected abstract initializeTagsMapping(): Promise<void>;
  protected abstract readTagsMapping(): Promise<Record<string, string[]>>;
  protected abstract writeTagsMapping(tagsMapping: Record<string, string[]>): Promise<void>;

  protected abstract readCacheEntry(cacheKey: string, cacheType: CacheEntryType): Promise<CacheHandlerValue | null>;
  protected abstract writeCacheEntry(
    cacheKey: string,
    cacheValue: CacheHandlerValue,
    cacheType: CacheEntryType
  ): Promise<void>;

  /** The stored build metadata, or null when none is stored. Throws when it can't be read. */
  protected abstract readBuildMeta(): Promise<BuildMeta | null>;
  protected abstract writeBuildMeta(meta: BuildMeta): Promise<void>;
  /**
   * Make a new build's route cache safe to serve from, before the build is recorded; `previous` is the
   * stored build being replaced. Entries from other builds are already misses, so work that only frees
   * storage can wait for onBuildCurrent().
   */
  protected abstract invalidateRouteCache(previous: BuildMeta): Promise<void>;

  // ============================================================================
  // Shared tag mapping methods
  // ============================================================================

  protected async updateTagsMapping(cacheKey: string, tags: string[], isDelete = false): Promise<void> {
    try {
      const tagsMapping = await this.readTagsMapping();

      if (isDelete) {
        this.removeKeysFromAllTags(tagsMapping, [cacheKey]);
      } else {
        this.addKeyToTags(tagsMapping, cacheKey, tags);
      }

      await this.writeTagsMapping(tagsMapping);
    } catch (error) {
      this.log.error('Error updating tags mapping:', error);
    }
  }

  /**
   * Removes cache keys from all tag mappings they're associated with.
   * This is used when cache entries are deleted to keep the tag mapping consistent.
   * Empty tags are cleaned up automatically.
   */
  private removeKeysFromAllTags(tagsMapping: Record<string, string[]>, keysToRemove: string[]): void {
    const keysSet = new Set(keysToRemove);

    for (const tag of Object.keys(tagsMapping)) {
      tagsMapping[tag] = tagsMapping[tag].filter((key) => !keysSet.has(key));
      if (tagsMapping[tag].length === 0) {
        delete tagsMapping[tag];
      }
    }
  }

  private addKeyToTags(tagsMapping: Record<string, string[]>, cacheKey: string, tags: string[]): void {
    for (const tag of tags) {
      if (!tagsMapping[tag]) {
        tagsMapping[tag] = [];
      }
      if (!tagsMapping[tag].includes(cacheKey)) {
        tagsMapping[tag].push(cacheKey);
      }
    }
  }

  // ============================================================================
  // Build invalidation
  // ============================================================================

  private async checkBuildInvalidation(): Promise<void> {
    // `buildId` holds the generation ID (build ID + deployment ID).
    const currentBuildId = getProcessGeneration();
    if (isFallbackGeneration(currentBuildId)) {
      // Unique to this process, so it would purge the CDN and clean up the route
      // cache on every cold start. build-meta.json is not written either.
      this.log.warn(
        `BUILD_ID unreadable (generation ${currentBuildId}); skipping build invalidation. Neither ` +
          `.next/BUILD_ID nor .next/build-manifest.json is readable under ${process.cwd()}, so a new build is ` +
          `not detected: on a deploy the route cache is not deleted, the CDN is not purged, and route entries ` +
          `from earlier builds are served. Start the server from the directory that contains .next.`
      );
      return;
    }
    const timestamp = Date.now();
    const builtAt = (await loadBuildTime(this.context?.serverDistDir, timestamp)) ?? undefined;
    const currentMeta: BuildMeta = { buildId: currentBuildId, timestamp, builtAt };

    let buildMeta: BuildMeta | null;
    try {
      buildMeta = await this.readBuildMeta();
    } catch (error) {
      // Not a first run: the previous generation is unknown, so the check
      // (and any wipe and purge) is left to the next handler. Next.js
      // constructs one per request (IncrementalCache is request-scoped).
      this.log.warn(
        'Could not read build metadata; the build check is retried by the next request that uses the cache:',
        error
      );
      throw error;
    }

    if (!buildMeta) {
      // First run: nothing to invalidate.
      await this.writeBuildMeta(currentMeta);
      buildRecordedAt = currentMeta.timestamp;
      return;
    }

    if (buildMeta.buildId !== currentBuildId) {
      // warn, not info: once per deploy, and must be visible without CACHE_DEBUG
      this.log.warn(
        `New build detected (${buildMeta.buildId || '(unreadable)'} -> ${currentBuildId}), invalidating route cache`
      );

      await this.invalidateRouteCache(buildMeta);
      await this.onNewGeneration(buildMeta);

      // Last, so a process that dies part-way leaves the new build undetected
      // and the next start resumes the invalidation.
      await this.writeBuildMeta(currentMeta);
      buildRecordedAt = currentMeta.timestamp;
    } else {
      buildRecordedAt = buildMeta.timestamp;
    }
    this.onBuildCurrent();
  }

  /** Stored build metadata that isn't valid JSON counts as an unknown previous generation. */
  protected parseBuildMeta(data: string): BuildMeta {
    try {
      return JSON.parse(data) as BuildMeta;
    } catch {
      this.log.warn('Stored build metadata is not valid JSON; treating it as a different build');
      return { buildId: '', timestamp: 0 };
    }
  }

  /**
   * Called once the stored build is this process's, and not awaited: work that
   * must not hold up requests starts here. Not called on a first run.
   * Default: nothing.
   */
  protected onBuildCurrent(): void {
    // Default implementation does nothing
  }

  /**
   * Called once a new build (generation) replaces `previous`, after the route
   * cache is invalidated. Default: nothing.
   */
  protected async onNewGeneration(_previous: BuildMeta): Promise<void> {
    // Default implementation does nothing
  }

  // ============================================================================
  // Serialization helpers
  // ============================================================================

  protected serializeForStorage(data: CacheData): SerializedCacheData {
    return serializeForStorage(data);
  }

  protected deserializeFromStorage(data: SerializedCacheData): CacheData {
    return deserializeFromStorage(data);
  }

  // ============================================================================
  // Cache type determination
  // ============================================================================

  protected determineCacheType(ctx?: CacheHandlerParametersGet[1]): CacheEntryType {
    if (!ctx) {
      return 'route';
    }

    // The image optimizer (`images.customCacheHandler: true`) calls get() with
    // `{ kind: 'IMAGE', isFallback: false }` — check this before the fetch checks
    // below, since it doesn't carry any of the fetchCache/fetchUrl/fetchIdx fields.
    if ('kind' in ctx && ctx.kind === 'IMAGE') {
      return 'image';
    }

    if ('fetchCache' in ctx && ctx.fetchCache === true) {
      return 'fetch';
    }

    if ('fetchUrl' in ctx) {
      return 'fetch';
    }

    if ('fetchIdx' in ctx) {
      return 'fetch';
    }

    return 'route';
  }

  protected determineCacheTypeFromValue(incrementalCacheValue: CacheHandlerParametersSet[1]): CacheEntryType {
    if (incrementalCacheValue && typeof incrementalCacheValue === 'object' && 'kind' in incrementalCacheValue) {
      if (incrementalCacheValue.kind === 'FETCH') {
        return 'fetch';
      }
      if (incrementalCacheValue.kind === 'IMAGE') {
        return 'image';
      }
    }
    return 'route';
  }

  // ============================================================================
  // Tag extraction from cached data headers
  // ============================================================================

  /**
   * Extracts cache tags from the cached data's headers.
   * Next.js stores tags in x-next-cache-tags header on the cached data
   * regardless of minimal mode. This is a fallback for when ctx.tags is empty
   * (common in Next.js 16.2+ for page cache entries).
   */
  private extractTagsFromDataHeaders(data: CacheHandlerParametersSet[1]): string[] {
    if (!data || typeof data !== 'object') {
      this.log.debug('extractTagsFromDataHeaders: no data or not an object');
      return [];
    }

    const record = data as unknown as Record<string, unknown>;
    const kind = typeof record.kind === 'string' ? record.kind : 'unknown';
    const headers = record.headers as Record<string, string | undefined> | undefined;

    if (!headers) {
      this.log.debug(`extractTagsFromDataHeaders: no headers on data (kind=${kind})`);
      return [];
    }

    const tagHeader = headers['x-next-cache-tags'];
    if (!tagHeader) {
      this.log.debug(`extractTagsFromDataHeaders: data.headers exists but no x-next-cache-tags (kind=${kind})`);
      return [];
    }

    const tags = tagHeader.split(',');
    this.log.info(`extractTagsFromDataHeaders: found ${tags.length} tags from data.headers (kind=${kind})`);
    this.log.debug('extractTagsFromDataHeaders: tags:', tags);
    return tags;
  }

  /**
   * Records a page, route handler or Pages Router entry's tags for the current response's Surrogate-Key.
   * Never throws: it runs inside get()'s hit decision and before set()'s write.
   */
  private recordRouteTags(cacheKey: string, entry: CacheHandlerValue): void {
    if (!isRecordingResponseTags()) {
      return;
    }
    try {
      const value = (entry.value ?? null) as { kind?: string; headers?: unknown } | null;
      const kind = value?.kind ?? '';
      // Pages Router entries, with a redirect or a notFound (stored as null), carry no Next tags;
      // the page and its /_next/data JSON share this entry.
      const isPagesEntry = value === null || kind === 'PAGES' || kind === 'REDIRECT';
      if (!isPagesEntry && !ROUTE_KINDS.has(kind)) {
        return;
      }
      const pagePath = isPagesEntry ? cacheKeyToPurgePath(cacheKey) : null;
      recordResponseTags(entry.tags, tagsFromHeaders(value?.headers), pagePath ? pagesRouterTags(pagePath) : null);
    } catch (error) {
      this.log.warn(`Could not record the tags of ${cacheKey}:`, error);
    }
  }

  /**
   * Whether a page, route handler or Pages Router entry carries a tag whose
   * expiry has passed. Fetch entries are checked by hasExpiredFetchTags().
   */
  private hasExpiredRouteTags(entry: CacheHandlerValue): boolean {
    const value = entry.value as { kind?: string; headers?: Record<string, unknown> } | null;
    if (!value || !ROUTE_KINDS.has(value.kind ?? '')) {
      return false;
    }

    const header = value.headers?.['x-next-cache-tags'];
    const tags = new Set([...(entry.tags ?? []), ...(typeof header === 'string' ? header.split(',') : [])]);
    return tags.size > 0 && areTagsExpired([...tags], entry.lastModified);
  }

  /**
   * Whether a fetch entry carries a tag, or an implicit tag of the requesting
   * route, revalidated after it was written. Next.js 16 checks this itself;
   * Next.js 15 leaves it to the FileSystemCache this handler replaces.
   */
  private hasExpiredFetchTags(entry: CacheHandlerValue, ctx?: CacheHandlerParametersGet[1]): boolean {
    if (nextChecksFetchTags || (entry.value as { kind?: string } | null)?.kind !== 'FETCH' || !ctx) {
      return false;
    }

    const fetchCtx = ctx as { tags?: string[]; softTags?: string[] };
    const tags = [...(fetchCtx.tags ?? []), ...(fetchCtx.softTags ?? [])];
    return tags.length > 0 && areTagsExpired(tags, entry.lastModified);
  }

  // ============================================================================
  // CacheHandler interface implementation
  // ============================================================================

  async get(
    cacheKey: CacheHandlerParametersGet[0],
    ctx?: CacheHandlerParametersGet[1]
  ): Promise<CacheHandlerValue | null> {
    this.log.debug(`GET: ${cacheKey}`);

    // Waits for the build check (see initPromise).
    await this.ensureInitialized();
    // Before any tag check: Next's own checks run on what get() returns.
    await this.refreshRevalidations();

    try {
      const cacheType = this.determineCacheType(ctx);
      const entry = await this.readCacheEntry(cacheKey, cacheType);

      if (!entry) {
        // Our store only holds entries written at *runtime*. The initial value
        // for a statically prerendered route/handler is emitted at build to
        // `<serverDistDir>/app|pages/<key>.body|.html|.meta` and is never
        // written through this handler — so a plain store miss here would send
        // Next off to regenerate the route on demand, discarding the build-time
        // output (e.g. a `'use cache'` value computed during the build phase).
        // Next's own FileSystemCache seeds itself from those files; since we
        // replace it, we must reproduce that read-through.
        //
        // Doesn't apply to images: `/_next/image` requests are always resolved
        // on demand (never build-time prerendered), and this fallback delegates
        // to Next's page/fetch FileSystemCache, which doesn't understand the
        // `kind: 'IMAGE'` ctx shape.
        if (cacheType !== 'image') {
          const prerender = await this.getBuildPrerender(cacheKey, ctx);
          if (prerender) {
            this.log.debug(`HIT (build prerender): ${cacheKey} (${cacheType})`);
            this.recordRouteTags(cacheKey, prerender);
            return prerender;
          }
        }

        this.log.debug(`MISS: ${cacheKey} (${cacheType})`);
        return null;
      }

      // revalidateTag keeps entries so a stale one can be served while it
      // regenerates. An expired one must not be: Next.js 16.2 serves it as stale
      // anyway, and 16.3 re-renders the whole route. FileSystemCache returns null.
      if (this.hasExpiredRouteTags(entry) || this.hasExpiredFetchTags(entry, ctx)) {
        this.log.debug(`MISS: ${cacheKey} (${cacheType}, expired tag)`);
        return null;
      }

      this.log.debug(`HIT: ${cacheKey} (${cacheType})`, {
        entryType: typeof entry,
        hasValue: entry && typeof entry === 'object' && 'value' in entry,
      });

      this.recordRouteTags(cacheKey, entry);
      this.onServed(cacheKey, cacheType);
      return entry;
    } catch (error) {
      this.log.error(`Error reading cache for key ${cacheKey}:`, error);
      return null;
    }
  }

  /**
   * Read-through to Next.js's built-in FileSystemCache for build-time
   * prerendered routes, used only when our own store misses.
   *
   * Safe against revalidation: the FileSystemCache we build shares the process
   * `tagsManifest` external singleton that {@link revalidateTag} writes to, so
   * FileSystemCache's own `areTagsExpired` check suppresses a build prerender
   * whose tag has since been revalidated (returns null) rather than resurrecting
   * stale content. Applies to both file- and GCS-backed handlers because
   * build-time prerenders always live on local disk in the deployed image.
   */
  private async getBuildPrerender(
    cacheKey: CacheHandlerParametersGet[0],
    ctx?: CacheHandlerParametersGet[1]
  ): Promise<CacheHandlerValue | null> {
    try {
      const fallback = await this.loadBuildPrerenderFallback();
      if (!fallback) {
        return null;
      }

      const entry = await fallback.get(cacheKey, ctx);
      return entry ? this.withBuildLastModified(cacheKey, entry) : null;
    } catch (error) {
      this.log.debug(`Build-prerender fallback failed for ${cacheKey}:`, error);
      return null;
    }
  }

  /**
   * Replaces a normalized mtime (see NORMALIZED_MTIME_BEFORE) as a build
   * prerender's age with the time this build was first recorded, or this
   * process's start when no build is recorded. Leaves -1, Next's "a tag
   * expired" signal, unchanged. Not stale-prone: FileSystemCache has already
   * checked the entry's tags against the 1980 time, which no revalidation
   * predates.
   */
  private withBuildLastModified(cacheKey: string, entry: CacheHandlerValue): CacheHandlerValue {
    const { lastModified } = entry;
    if (typeof lastModified !== 'number' || lastModified < 0 || lastModified >= NORMALIZED_MTIME_BEFORE) {
      return entry;
    }
    const builtAt = buildRecordedAt ?? processStartedAt;
    this.log.debug(
      `Build prerender ${cacheKey} has a normalized mtime (${new Date(lastModified).toISOString()}); ` +
        `dating it ${new Date(builtAt).toISOString()}`
    );
    return { ...entry, lastModified: builtAt };
  }

  private loadBuildPrerenderFallback(): Promise<FileSystemCacheLike | null> {
    if (!this.buildPrerenderFallbackPromise) {
      this.buildPrerenderFallbackPromise = (async () => {
        const Ctor = await loadFileSystemCacheCtor();
        if (!Ctor) {
          return null;
        }
        try {
          return new Ctor(this.context);
        } catch (error) {
          this.log.warn('Build-prerender fallback unavailable:', error);
          return null;
        }
      })();
    }

    return this.buildPrerenderFallbackPromise;
  }

  async set(
    cacheKey: CacheHandlerParametersSet[0],
    incrementalCacheValue: CacheHandlerParametersSet[1],
    ctx: CacheHandlerParametersSet[2] & {
      tags?: string[];
      revalidate?: Revalidate;
    }
  ): Promise<void> {
    // Waits for the build check, so a write isn't deleted by a new build's delete.
    await this.ensureInitialized();

    const cacheType = this.determineCacheTypeFromValue(incrementalCacheValue);

    this.log.debug(`SET: ${cacheKey} (${cacheType})`, {
      valueType: typeof incrementalCacheValue,
      hasKind: incrementalCacheValue && typeof incrementalCacheValue === 'object' && 'kind' in incrementalCacheValue,
    });

    try {
      const { tags: ctxTags = [] } = ctx;

      // Extract tags from the cached data's headers as well.
      // In Next.js 16.2+, ctx.tags may be empty for page cache entries
      // (see https://github.com/vercel/next.js/issues/78864), but the tags
      // are always present in data.headers['x-next-cache-tags'].
      // We merge both sources (deduplicated) to ensure we never miss tags,
      // whether they come from ctx or from the cached data headers.
      const headerTags = this.extractTagsFromDataHeaders(incrementalCacheValue);
      const tags = [...new Set([...ctxTags, ...headerTags])];

      const cacheHandlerValue: CacheHandlerValue = {
        value: incrementalCacheValue,
        lastModified: Date.now(),
        tags: Object.freeze(tags),
      };

      // Before the write: the response's headers can go out while the write is pending.
      this.recordRouteTags(cacheKey, cacheHandlerValue);

      await this.writeCacheEntry(cacheKey, cacheHandlerValue, cacheType);

      if (tags.length > 0) {
        await this.updateTagsMapping(cacheKey, tags);
        this.log.debug(`Updated tags mapping for ${cacheKey} with tags:`, tags);
      }

      // For route cache updates (ISR), trigger edge cache invalidation
      if (cacheType === 'route') {
        this.onRouteCacheSet(cacheKey, (incrementalCacheValue as { kind?: string } | null)?.kind, tags);
      }

      this.log.debug(`Cached ${cacheKey} in ${cacheType} cache`);
    } catch (error) {
      this.log.error(`Error setting cache for key ${cacheKey}:`, error);
    }
  }

  async revalidateTag(
    tag: CacheHandlerParametersRevalidateTag[0],
    durations?: CacheHandlerParametersRevalidateTag[1]
  ): Promise<void> {
    this.log.debug(`REVALIDATE TAG: ${tag}`);

    const tagArray = [tag].flat();

    // Record the invalidation in Next.js's shared tagsManifest instead of
    // deleting entries, as FileSystemCache does. A stale entry stays servable
    // while it regenerates, and PPR routes can resume from it; get() drops one
    // whose tag has expired.
    //
    // `durations.expire` (present when the caller passed a cacheLife profile,
    // e.g. `revalidateTag(tag, 'minutes')`) sets a FUTURE expiry, which keeps
    // areTagsExpired() false and areTagsStale() true — a soft/background
    // revalidation. Omitting it while `durations` is still present (no
    // `expire` on the profile) leaves any previously-set expiry untouched.
    // No `durations` at all (e.g. `updateTag()`, which never carries a
    // profile) forces an immediate/hard expiry — correct there, since
    // updateTag's whole point is read-your-own-writes within the same action.
    // This mirrors Next's own FileSystemCache.revalidateTag exactly.
    const now = Date.now();
    const revalidations: SharedRevalidationMap = {};
    for (const currentTag of tagArray) {
      const existingEntry = getTagRevalidation(currentTag) ?? {};
      let updates: { stale?: number; expired?: number };
      if (durations) {
        updates = { ...existingEntry, stale: now };
        if (durations.expire !== undefined) {
          updates.expired = now + durations.expire * 1000;
        }
      } else {
        updates = { ...existingEntry, expired: now };
      }
      setTagRevalidation(currentTag, updates);
      revalidations[currentTag] = { ...updates, at: now };
    }

    // Published before the tags map is read: an instance flushing a key after
    // that read then sees the revalidation and purges the key itself.
    const published = await this.publishRevalidations(revalidations);
    if (!this.needsAffectedKeys()) {
      this.log.info(`Revalidated tags ${tagArray.join(', ')}`);
      await this.onRevalidateComplete(tagArray, [], published);
      return;
    }
    const affectedKeys = await this.findAffectedKeys(tagArray);

    this.log.info(`Revalidated tags ${tagArray.join(', ')}; ${new Set(affectedKeys).size} cache keys affected`);

    // Hook for subclasses to perform additional cleanup (e.g., edge cache clearing)
    await this.onRevalidateComplete(tagArray, affectedKeys, published);
  }

  /** Cache keys stored under any of `tags`, from the tags map and the build's prerenders. */
  protected async findAffectedKeys(tags: string[]): Promise<string[]> {
    let tagsMapping: Record<string, string[]>;
    try {
      tagsMapping = await this.readTagsMapping();
    } catch (error) {
      this.log.error('Error reading tags mapping; only build prerender keys are known for these tags:', error);
      tagsMapping = {};
    }

    // Build prerenders never pass through set(), so their keys come from the build output.
    const buildTags = isBuildPhase() ? {} : await loadBuildPrerenderTags(this.context?.serverDistDir);

    const affectedKeys: string[] = [];
    for (const currentTag of tags) {
      const cacheKeysForTag = [...new Set([...(tagsMapping[currentTag] ?? []), ...(buildTags[currentTag] ?? [])])];

      if (cacheKeysForTag.length === 0) {
        this.log.debug(`No cache entries found for tag: ${currentTag}`);
        continue;
      }

      this.log.debug(`Found ${cacheKeysForTag.length} cache entries for tag: ${currentTag}`);
      affectedKeys.push(...cacheKeysForTag);
    }
    return affectedKeys;
  }

  /**
   * Whether onRevalidateComplete needs the cache keys of the revalidated tags. When it does not,
   * revalidateTag skips reading the tags map and passes no keys. Default: it does.
   */
  protected needsAffectedKeys(): boolean {
    return true;
  }

  /**
   * Hook called after revalidation is complete.
   * Subclasses can override to perform additional cleanup.
   */
  protected async onRevalidateComplete(_tags: string[], _affectedKeys: string[], _published = true): Promise<void> {
    // Default implementation does nothing
  }

  /**
   * Hook called when a route cache entry is set (ISR page update), with the
   * entry's kind (APP_PAGE, APP_ROUTE, PAGES) and its tags. Subclasses can
   * override to perform edge cache invalidation.
   */
  protected onRouteCacheSet(_cacheKey: string, _kind?: string, _tags?: readonly string[]): void {
    // Default implementation does nothing
  }

  /** Hook called when get() returns a stored entry. Default: nothing. */
  protected onServed(_cacheKey: string, _cacheType: CacheEntryType): void {
    // Default implementation does nothing
  }

  /**
   * Share revalidations with other instances. Resolves false if they could not
   * be stored yet. Default: this process only.
   */
  protected async publishRevalidations(_revalidations: SharedRevalidationMap): Promise<boolean> {
    return true;
  }

  /** Apply revalidations made by other instances to tagsManifest. Default: none. */
  protected async refreshRevalidations(): Promise<void> {
    // Default implementation does nothing
  }

  resetRequestCache(): void {
    this.log.debug('RESET REQUEST CACHE: No-op for this cache handler');
    // For persistent cache handlers, this is typically a no-op since we're not maintaining
    // per-request caches. The storage backend is the source of truth.
  }
}
