import type { Logger } from '../utils/logger.js';

/**
 * The shared state the GCS handlers keep outside their cache entries, behind
 * interfaces so a backend other than GCS can hold it. Cache entries and the
 * tags map stay on GCS and are not covered here.
 */

/** A tag's revalidation, as Next's tagsManifest records it, plus when it happened. */
export interface SharedRevalidation {
  stale?: number;
  expired?: number;
  at: number;
}

export type SharedRevalidationMap = Record<string, SharedRevalidation>;

/** Stored data is read back from shared storage, so check its shape before trusting it. */
export function isRevalidation(value: unknown): value is SharedRevalidation {
  return typeof value === 'object' && value !== null && typeof (value as SharedRevalidation).at === 'number';
}

/**
 * Tag revalidations shared by every instance. An entry may be malformed (see
 * isRevalidation): readers skip a malformed entry, and record() and prune()
 * replace or remove that entry.
 */
export interface RevalidationStore {
  /**
   * A value that changes whenever the stored revalidations change, or null
   * when none are stored. Cheaper than load(): poll it, and load only when it
   * has changed.
   */
  version(): Promise<string | number | null>;
  /** Every stored revalidation, and the version it was read at. Throws when the store can't be read. */
  load(): Promise<{ revalidations: SharedRevalidationMap; version: string | number }>;
  /**
   * Store `entries`, keeping per tag whichever of the stored and the given
   * revalidation has the later `at`, without losing another instance's
   * concurrent record(). `onLoaded`, if given, receives what the store held
   * each time record() reads it. Throws when the entries could not be stored.
   */
  record(entries: SharedRevalidationMap, onLoaded?: (stored: SharedRevalidationMap) => void): Promise<void>;
  /**
   * Remove those of `tags` whose stored revalidation is older than `cutoff`,
   * or malformed. A tag revalidated again since it was selected is kept.
   * Returns the number removed.
   */
  prune(cutoff: number, tags: string[]): Promise<number>;
}

export interface BuildMeta {
  buildId: string;
  timestamp: number;
  /** When the build's prerenders were written (see loadBuildTime); absent before 0.13.1. */
  builtAt?: number;
  /**
   * The Surrogate-Key the build's responses carry (see build-key.ts), which the
   * next build purges in place of the whole site. Absent when they carry none:
   * recorded by an earlier version, or with CACHE_SURROGATE_KEYS=off.
   */
  buildKey?: string;
}

/** Stored build metadata that isn't a JSON object counts as an unknown previous build. */
export function parseBuildMeta(data: string, log: Logger): BuildMeta {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as BuildMeta;
    }
  } catch {
    // Logged below.
  }
  log.warn('Stored build metadata is not a JSON object; treating it as a different build');
  return { buildId: '', timestamp: 0 };
}

/** The build a handler last recorded as current. */
export interface BuildMetaStore {
  /**
   * The stored build, or null when none is stored. Stored data that can't be
   * parsed reads as `{ buildId: '', timestamp: 0 }`, an unknown previous
   * build. Throws when the store can't be read.
   */
  read(): Promise<BuildMeta | null>;
  /** Replace the stored build. Throws when it could not be stored. */
  write(meta: BuildMeta): Promise<void>;
}

/** When each `use cache` tag was last invalidated, in ms since the epoch. */
export type TagTimestamps = Record<string, number>;

/** The `use cache` handler's tag invalidation times, shared by every instance. */
export interface UseCacheTagStore {
  /** The stored timestamps, or null when none are stored. Throws when they can't be read. */
  load(): Promise<TagTimestamps | null>;
  /**
   * Merge in both directions, keeping the later timestamp per tag: what the
   * store holds is merged into `timestamps`, then `timestamps` is stored,
   * without losing another instance's concurrent update(). Nothing is written
   * when the store already holds the result. Throws when it could not be
   * stored; what the store held stays merged into `timestamps`.
   */
  update(timestamps: Map<string, number>): Promise<void>;
}

/** Merge `stored` into `timestamps`, keeping the later timestamp per tag. */
export function mergeTagTimestamps(timestamps: Map<string, number>, stored: TagTimestamps): void {
  for (const [tag, timestamp] of Object.entries(stored)) {
    const existing = timestamps.get(tag);
    if (!existing || timestamp > existing) {
      timestamps.set(tag, timestamp);
    }
  }
}

/** Whether two sets of tag timestamps hold the same tags with the same times. */
export function sameTimestamps(a: TagTimestamps, b: TagTimestamps): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) {
    return false;
  }
  return aKeys.every((tag) => a[tag] === b[tag]);
}
