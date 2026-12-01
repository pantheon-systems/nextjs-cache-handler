import * as fs from 'fs';
import * as path from 'path';
import type { UseCacheEntry, UseCacheHandler, UseCacheStats, UseCacheEntryInfo } from './types.js';
import { serializeUseCacheEntry, deserializeUseCacheEntry } from '../../utils/stream-serialization.js';
import { getBuildStore } from './build-store.js';
import { createLogger } from '../../utils/logger.js';
import { recordResponseTags } from '../../utils/surrogate-keys.js';
import { safeJoin } from '../../utils/path-safety.js';
import { toObjectName } from '../../utils/object-names.js';
import { getCacheGenerationId, isBuildPhase } from '../../utils/build-detection.js';
const log = createLogger('UseCacheFileHandler');

/**
 * Configuration for UseCacheFileHandler.
 */
export interface UseCacheFileHandlerConfig {
  /**
   * Directory to store cache files.
   * Defaults to .next/cache/use-cache
   */
  cacheDir?: string;
}

/**
 * File-based cache handler for Next.js 16 'use cache' directive.
 * Implements the cacheHandlers (plural) interface.
 *
 * Suitable for:
 * - Local development
 * - Single-instance deployments
 * - Testing
 */
export class UseCacheFileHandler implements UseCacheHandler {
  private readonly cacheDir: string;
  private readonly tagsFile: string;
  // Resolved once per instance, not per call: getCacheGenerationId()'s last-resort
  // fallback (no .next/BUILD_ID or build-manifest.json present) is
  // `fallback-${Date.now()}`, which is NOT stable across separate calls --
  // comparing a fresh get()-time value against a fresh set()-time value would
  // spuriously mismatch even within the same build.
  // Holds the generation ID; the `buildId`/`__buildId` field names are kept.
  private readonly buildId: string = getCacheGenerationId();
  private tagTimestamps: Map<string, number> = new Map();

  constructor(config: UseCacheFileHandlerConfig = {}) {
    this.cacheDir = config.cacheDir ?? path.join(process.cwd(), '.next', 'cache', 'use-cache');
    this.tagsFile = safeJoin(this.cacheDir, '_tags.json');

    this.ensureCacheDir();
    this.loadTagTimestamps();

    log.debug('Initialized with cache dir:', this.cacheDir);
  }

  private ensureCacheDir(): void {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        log.error('Error creating cache directory:', error);
      }
    }
  }

  private loadTagTimestamps(): void {
    try {
      if (fs.existsSync(this.tagsFile)) {
        const data = fs.readFileSync(this.tagsFile, 'utf-8');
        const parsed = JSON.parse(data);
        this.tagTimestamps = new Map(Object.entries(parsed));
      }
    } catch (error) {
      log.warn('Error loading tag timestamps:', error);
      this.tagTimestamps = new Map();
    }
  }

  private saveTagTimestamps(): void {
    try {
      const obj = Object.fromEntries(this.tagTimestamps);
      fs.writeFileSync(this.tagsFile, JSON.stringify(obj, null, 2), 'utf-8');
    } catch (error) {
      log.error('Error saving tag timestamps:', error);
    }
  }

  private getCacheFilePath(cacheKey: string): string {
    return safeJoin(this.cacheDir, `${toObjectName(cacheKey)}.json`);
  }

  /**
   * Check if an entry is expired based on revalidate time.
   */
  private isExpired(entry: UseCacheEntry): boolean {
    const now = Date.now();
    const age = now - entry.timestamp;
    const revalidateMs = entry.revalidate * 1000;

    // Entry is expired if it's older than revalidate time
    if (age > revalidateMs) {
      return true;
    }

    // Also check if any of the entry's tags have been invalidated
    for (const tag of entry.tags) {
      const tagTimestamp = this.tagTimestamps.get(tag);
      if (tagTimestamp && tagTimestamp > entry.timestamp) {
        return true;
      }
    }

    return false;
  }

  /**
   * Retrieve a cache entry.
   */
  async get(cacheKey: string, softTags: string[]): Promise<UseCacheEntry | undefined> {
    log.debug(`GET: ${cacheKey}`);

    // A build uses Next's per-process store -- see the GCS handler.
    if (isBuildPhase()) {
      return getBuildStore().get(cacheKey, softTags);
    }

    try {
      const filePath = this.getCacheFilePath(cacheKey);

      if (!fs.existsSync(filePath)) {
        log.debug(`MISS: ${cacheKey} (not found)`);
        return undefined;
      }

      const data = fs.readFileSync(filePath, 'utf-8');
      const stored = JSON.parse(data);

      // An entry written by a different build must never be served as current
      // -- see the matching comment in the GCS handler's get().
      if (stored.__buildId && stored.__buildId !== this.buildId) {
        log.debug(`MISS: ${cacheKey} (stale build: ${stored.__buildId} != ${this.buildId})`);
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore deletion errors
        }
        return undefined;
      }

      const entry = deserializeUseCacheEntry(stored);

      // Check expiration
      if (this.isExpired(entry)) {
        log.debug(`MISS: ${cacheKey} (expired)`);
        // Optionally delete expired entry
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore deletion errors
        }
        return undefined;
      }

      log.debug(`HIT: ${cacheKey}`);
      recordResponseTags([...(entry.tags ?? []), ...(softTags ?? [])]);

      return entry;
    } catch (error) {
      log.error(`Error reading cache for key ${cacheKey}:`, error);
      return undefined;
    }
  }

  /**
   * Store a cache entry.
   * CRITICAL: Must await pendingEntry before storing.
   */
  async set(cacheKey: string, pendingEntry: Promise<UseCacheEntry>): Promise<void> {
    log.debug(`SET: ${cacheKey}`);

    // Build-time results must not reach runtime reads -- see the GCS handler.
    if (isBuildPhase()) {
      return getBuildStore().set(cacheKey, pendingEntry);
    }

    try {
      // CRITICAL: Await the pending entry
      const entry = await pendingEntry;
      recordResponseTags(entry.tags);

      // An empty tags list is normal for a function without cacheTag(), and is also what
      // Next.js sends when it drops the tags (https://github.com/vercel/next.js/issues/78864).
      if ((entry.tags?.length ?? 0) === 0) {
        log.debug(`SET ${cacheKey}: no tags (none declared, or not passed on by Next.js)`);
      }

      const serialized = await serializeUseCacheEntry(entry);
      // __buildId is our own addition (not part of SerializedUseCacheEntry) --
      // see the matching check in get().
      const withBuildId = { ...serialized, __buildId: this.buildId };
      const filePath = this.getCacheFilePath(cacheKey);

      fs.writeFileSync(filePath, JSON.stringify(withBuildId, null, 2), 'utf-8');

      log.debug(`Cached ${cacheKey} with ${entry.tags?.length ?? 0} tags`);
    } catch (error) {
      log.error(`Error setting cache for key ${cacheKey}:`, error);
    }
  }

  /**
   * Synchronize tag state from external source.
   * For file-based handler, this reloads from disk.
   */
  async refreshTags(): Promise<void> {
    log.debug('REFRESH TAGS');
    this.loadTagTimestamps();
  }

  /**
   * Return maximum revalidation timestamp for given tags. Next.js 16 passes
   * an array; Next.js 15 spreads the tags as arguments.
   */
  async getExpiration(...args: (string | string[])[]): Promise<number> {
    const tags = args.flat();
    let maxTimestamp = 0;

    for (const tag of tags) {
      const timestamp = this.tagTimestamps.get(tag) ?? 0;
      if (timestamp > maxTimestamp) {
        maxTimestamp = timestamp;
      }
    }

    log.debug(`GET EXPIRATION for [${tags.join(', ')}]: ${maxTimestamp}`);
    return maxTimestamp;
  }

  /** Next.js 15's name for {@link updateTags}, with the tags spread as arguments. */
  async expireTags(...tags: string[]): Promise<void> {
    await this.updateTags(tags, []);
  }

  /**
   * Invalidate cache entries with matching tags.
   *
   * Updates tag timestamps so that subsequent get() calls for entries
   * with these tags will return undefined (expired). CDN path-based
   * purging is handled by the legacy cacheHandler which maintains the
   * tag-to-path mapping — the use-cache handler only caches function
   * return values (opaque keys), not URL-addressable pages.
   */
  async updateTags(tags: string[], durations: number[]): Promise<void> {
    log.debug(`UPDATE TAGS: [${tags.join(', ')}]`);

    if (tags.length === 0) {
      return;
    }

    const now = Date.now();

    for (const tag of tags) {
      this.tagTimestamps.set(tag, now);
    }

    this.saveTagTimestamps();
    log.debug(`Updated ${tags.length} tag timestamps`);
  }

  /**
   * Get cache statistics for the use-cache entries.
   * Returns information about all valid (non-expired) cache entries.
   */
  async getStats(): Promise<UseCacheStats> {
    log.debug('GET STATS');

    const entries: UseCacheEntryInfo[] = [];
    const keys: string[] = [];

    try {
      if (!fs.existsSync(this.cacheDir)) {
        return { size: 0, entries: [], keys: [] };
      }

      const files = fs.readdirSync(this.cacheDir);

      for (const file of files) {
        // Skip tags file and non-JSON files
        if (file === '_tags.json' || !file.endsWith('.json')) {
          continue;
        }

        try {
          const filePath = safeJoin(this.cacheDir, file);
          const data = fs.readFileSync(filePath, 'utf-8');
          const stored = JSON.parse(data);

          // Reconstruct the key from the filename (reverse of sanitization)
          const key = file.replace('.json', '');

          // Deserialize to check expiration
          const entry = deserializeUseCacheEntry(stored);

          // Skip expired entries
          if (this.isExpired(entry)) {
            continue;
          }

          // Get file stats for size
          const fileStat = fs.statSync(filePath);

          const entryInfo: UseCacheEntryInfo = {
            key,
            tags: stored.tags || [],
            type: 'use-cache',
            lastModified: new Date(entry.timestamp).toISOString(),
            size: fileStat.size,
            revalidate: entry.revalidate,
            stale: entry.stale,
            expire: entry.expire,
          };

          entries.push(entryInfo);
          keys.push(key);
        } catch (error) {
          log.warn(`Error reading cache file ${file}:`, error);
        }
      }
    } catch (error) {
      log.error('Error getting cache stats:', error);
    }

    log.debug(`Found ${entries.length} valid cache entries`);

    return {
      size: entries.length,
      entries,
      keys,
    };
  }
}

export default UseCacheFileHandler;
