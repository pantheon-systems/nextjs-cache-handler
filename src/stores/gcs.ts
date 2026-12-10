import {
  isNotFound,
  isPreconditionFailure,
  readJsonObject,
  writeJsonObject,
  type BucketRef,
} from '../utils/gcs-json-object.js';
import type { Logger } from '../utils/logger.js';
import {
  isRevalidation,
  mergeTagTimestamps,
  parseBuildMeta,
  sameTimestamps,
  type BuildMeta,
  type BuildMetaStore,
  type RevalidationStore,
  type SharedRevalidationMap,
  type TagTimestamps,
  type UseCacheTagStore,
} from './types.js';

/**
 * Conditional rewrites of the revalidations object, retried after another
 * instance wrote the revalidations object first.
 */
const REVALIDATION_PRECONDITION_RETRIES = 5;
/**
 * Conditional rewrites of the `use cache` tag timestamps, retried after
 * another instance wrote the tag timestamps first.
 */
const TAG_TIMESTAMP_PRECONDITION_RETRIES = 3;

/**
 * Revalidations in one JSON object, keyed by tag. Writes are read-merge-write
 * with an `ifGenerationMatch` precondition, so concurrent writers retry
 * instead of overwriting each other. The object's generation is the version.
 */
export class GcsRevalidationStore implements RevalidationStore {
  constructor(
    private readonly bucket: BucketRef,
    private readonly key: string
  ) {}

  async version(): Promise<string | number | null> {
    try {
      const [metadata] = await (await this.bucket).file(this.key).getMetadata();
      return metadata.generation ?? 0;
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async load(): Promise<{ revalidations: SharedRevalidationMap; version: string | number }> {
    const { value, generation } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
    return { revalidations: value ?? {}, version: generation };
  }

  async record(entries: SharedRevalidationMap, onLoaded?: (stored: SharedRevalidationMap) => void): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const { value, generation } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
      const stored = value ?? {};
      onLoaded?.(stored);
      const merged: SharedRevalidationMap = { ...stored };
      let changed = false;
      for (const [tag, entry] of Object.entries(entries)) {
        if (!isRevalidation(merged[tag]) || merged[tag].at < entry.at) {
          merged[tag] = entry;
          changed = true;
        }
      }
      if (!changed) {
        return;
      }
      try {
        await writeJsonObject(this.bucket, this.key, merged, generation);
        return;
      } catch (error) {
        if (isPreconditionFailure(error) && attempt < REVALIDATION_PRECONDITION_RETRIES) {
          continue;
        }
        throw error;
      }
    }
  }

  async prune(cutoff: number, tags: string[]): Promise<number> {
    for (let attempt = 0; ; attempt++) {
      const { value: stored, generation } = await readJsonObject<SharedRevalidationMap>(this.bucket, this.key);
      const kept: SharedRevalidationMap = {};
      let removed = 0;
      for (const [tag, entry] of Object.entries(stored ?? {})) {
        // A tag revalidated again since the tag was selected is kept.
        if (tags.includes(tag) && (!isRevalidation(entry) || entry.at < cutoff)) {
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
        return removed;
      } catch (error) {
        if (isPreconditionFailure(error) && attempt < REVALIDATION_PRECONDITION_RETRIES) {
          continue;
        }
        throw error;
      }
    }
  }
}

/**
 * Build metadata in one JSON object, written unconditionally: the build that
 * starts last overwrites the metadata that earlier builds wrote.
 */
export class GcsBuildMetaStore implements BuildMetaStore {
  constructor(
    private readonly bucket: BucketRef,
    private readonly key: string,
    private readonly log: Logger
  ) {}

  async read(): Promise<BuildMeta | null> {
    let data: Buffer;
    try {
      [data] = await (await this.bucket).file(this.key).download();
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
    return parseBuildMeta(data.toString(), this.log);
  }

  async write(meta: BuildMeta): Promise<void> {
    await (await this.bucket).file(this.key).save(JSON.stringify(meta), {
      resumable: false,
      metadata: { contentType: 'application/json' },
    });
  }
}

/**
 * `use cache` tag timestamps in one JSON object. Loads go through the entries
 * client; updates are read-merge-write with an `ifGenerationMatch`
 * precondition through the tags client, which keeps its retries (see
 * StoragePurpose).
 */
export class GcsUseCacheTagStore implements UseCacheTagStore {
  constructor(
    private readonly bucket: BucketRef,
    private readonly tagsBucket: BucketRef,
    private readonly key: string,
    private readonly log: Logger
  ) {}

  async load(): Promise<TagTimestamps | null> {
    const file = (await this.bucket).file(this.key);
    const [exists] = await file.exists();
    if (!exists) {
      return null;
    }
    const [data] = await file.download();
    return JSON.parse(data.toString()) as TagTimestamps;
  }

  async update(timestamps: Map<string, number>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const { value: stored, generation } = await readJsonObject<TagTimestamps>(this.tagsBucket, this.key);
      if (stored) {
        mergeTagTimestamps(timestamps, stored);
      }

      const merged = Object.fromEntries(timestamps);
      if (stored && sameTimestamps(stored, merged)) {
        return;
      }

      try {
        await writeJsonObject(this.tagsBucket, this.key, merged, generation);
        return;
      } catch (error) {
        if (isPreconditionFailure(error) && attempt < TAG_TIMESTAMP_PRECONDITION_RETRIES) {
          this.log.debug(`Tag timestamps changed underneath us (generation ${generation}), re-reading`);
          continue;
        }
        throw error;
      }
    }
  }
}
