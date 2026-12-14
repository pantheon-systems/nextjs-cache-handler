import {
  isRevalidation,
  mergeTagTimestamps,
  sameTimestamps,
  type BuildMeta,
  type BuildMetaStore,
  type RevalidationStore,
  type SharedRevalidationMap,
  type TagTimestamps,
  type UseCacheTagStore,
} from './types.js';

/**
 * In-process implementations of the stores, for tests and for checking that a
 * new backend behaves as the GCS store behaves (see tests/stores/contract.ts).
 * Each call completes with no other call interleaved, so concurrent writers
 * never conflict. Values are copied in and out, as a real store would
 * serialize them.
 */

const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryRevalidationStore implements RevalidationStore {
  private stored: SharedRevalidationMap | null;
  private generation = 0;

  /** `initial` may hold malformed entries, as a stored object can. */
  constructor(initial?: Record<string, unknown>) {
    this.stored = initial ? (copy(initial) as SharedRevalidationMap) : null;
    if (initial) {
      this.generation++;
    }
  }

  async version(): Promise<string | number | null> {
    return this.stored ? this.generation : null;
  }

  async load(): Promise<{ revalidations: SharedRevalidationMap; version: string | number }> {
    return { revalidations: copy(this.stored ?? {}), version: this.stored ? this.generation : 0 };
  }

  async record(entries: SharedRevalidationMap, onLoaded?: (stored: SharedRevalidationMap) => void): Promise<void> {
    const merged = copy(this.stored ?? {});
    onLoaded?.(copy(merged));
    let changed = false;
    for (const [tag, entry] of Object.entries(entries)) {
      const current = merged[tag];
      if (!isRevalidation(current) || current.at < entry.at) {
        merged[tag] = copy(entry);
        changed = true;
      }
    }
    if (changed) {
      this.replace(merged);
    }
  }

  async prune(cutoff: number, tags: string[]): Promise<number> {
    const kept: SharedRevalidationMap = {};
    let removed = 0;
    for (const [tag, entry] of Object.entries(this.stored ?? {})) {
      if (tags.includes(tag) && (!isRevalidation(entry) || entry.at < cutoff)) {
        removed++;
      } else {
        kept[tag] = entry;
      }
    }
    if (removed > 0) {
      this.replace(kept);
    }
    return removed;
  }

  private replace(value: SharedRevalidationMap): void {
    this.stored = value;
    this.generation++;
  }
}

export class InMemoryBuildMetaStore implements BuildMetaStore {
  private stored: BuildMeta | null;

  constructor(initial?: BuildMeta) {
    this.stored = initial ? copy(initial) : null;
  }

  async read(): Promise<BuildMeta | null> {
    return this.stored ? copy(this.stored) : null;
  }

  async write(meta: BuildMeta): Promise<void> {
    this.stored = copy(meta);
  }
}

export class InMemoryUseCacheTagStore implements UseCacheTagStore {
  private stored: TagTimestamps | null;

  constructor(initial?: TagTimestamps) {
    this.stored = initial ? copy(initial) : null;
  }

  async load(): Promise<TagTimestamps | null> {
    return this.stored ? copy(this.stored) : null;
  }

  async update(timestamps: Map<string, number>): Promise<void> {
    if (this.stored) {
      mergeTagTimestamps(timestamps, this.stored);
    }
    const merged = Object.fromEntries(timestamps);
    if (this.stored && sameTimestamps(this.stored, merged)) {
      return;
    }
    this.stored = merged;
  }
}
