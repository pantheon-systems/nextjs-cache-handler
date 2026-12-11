import { randomUUID } from 'crypto';
import type { DeleteFileOptions, File } from '@google-cloud/storage';
import {
  ListPrefixError,
  deletePrefix,
  describeFailures,
  errorLabel,
  errorMessage,
  isDenied,
  listPrefixPages,
  type DeletePrefixProgress,
} from './gcs-delete-prefix.js';
import {
  isNotFound,
  isPreconditionFailure,
  readJsonObject,
  writeJsonObject,
  type BucketRef,
} from './gcs-json-object.js';
import type { Logger } from './logger.js';

/**
 * Deletes earlier builds' route entries in the background after a deploy; they
 * are already cache misses (see GcsCacheHandler.readCacheEntry), so this only
 * frees storage. A job object next to build-meta.json marks the work pending
 * and holds the lock and cursor, both renewed by one conditional write. A dead
 * holder's lock expires and a later instance resumes. A stalled holder sees
 * the job's generation change and stops, unless the change is only another
 * instance of its build noting a failed purge.
 */

/**
 * How long a lock lasts without renewal: long enough for a holder whose CPU
 * is throttled between requests to renew the lock.
 */
export const LOCK_TTL_MS = 60_000;
/**
 * How often the holder renews the lock and records its progress; the job
 * object takes about one write per second.
 */
export const RENEW_INTERVAL_MS = 15_000;
/** Runs that retry a failed CDN purge before the job gives up on it. */
export const MAX_PURGE_RUNS = 5;
/**
 * Wait after a failed background purge before the next, doubling each time.
 * Every instance checks about once a minute, so without the wait the
 * instances would use up every retry within seconds.
 */
export const PURGE_RETRY_DELAY_MS = 60_000;
/**
 * How often a run logs its progress; a large delete under throttled CPU can
 * run for most of an hour.
 */
export const PROGRESS_LOG_INTERVAL_MS = 5 * 60_000;

export interface CleanupTotals {
  listed: number;
  deleted: number;
  /** Kept because they belong to the build being kept. */
  kept: number;
  /** Kept because they were rewritten after they were listed. */
  changed: number;
  failed: number;
  failures: Record<string, number>;
  /** Runs that worked on the job, across instances. */
  runs: number;
  durationMs: number;
}

export interface CleanupJob {
  /** Generation whose route entries are kept; every other generation's are deleted. */
  keep: string;
  createdAt: number;
  /** False under CACHE_BUILD_INVALIDATION=off: nothing is deleted, only the tags map is pruned. */
  deleteEntries: boolean;
  /** The CDN purge for the new build failed and is still owed; `purgeRuns` counts the background retries. */
  purgePending?: boolean;
  /** The previous build's key that purge is for; absent for a purge of the whole site. */
  purgeKey?: string;
  purgeRuns?: number;
  /** No run retries the purge before this time. */
  purgeRetryAt?: number;
  /** Lock holder, and when the lock lapses without renewal. */
  owner?: string;
  expiresAt?: number;
  /** Last object name processed; the next run lists from it. */
  cursor?: string;
  /** All objects are deleted. */
  deleted?: boolean;
  /** The tags map is pruned. */
  pruned?: boolean;
  totals: CleanupTotals;
}

/** The tags map, as the clean-up prunes it. */
export interface CleanupTagsMap {
  /** The map's route keys by the name of the object each is stored under. */
  routeKeysByObject: () => Promise<Map<string, string[]>>;
  /** Queue a prune's removals, once per prune; may write when the map's flush interval has passed. */
  remove: (keys: string[]) => Promise<void>;
  /**
   * Write what is queued; resolves to whether the removals, and any keys added back, were stored.
   * Removals that were not stored are unqueued, so a later write does not store them after another
   * instance took the job over and added keys back.
   */
  flush: () => Promise<boolean>;
  /**
   * Queue the keys of these objects again, with the tags the objects hold now;
   * resolves to how many keys were queued.
   */
  restore: (keysByObject: Map<string, string[]>) => Promise<number>;
  /** e.g. `gs://bucket/cache/tags/tags.json`, for logs. */
  location: string;
  /** False when the map is not written (keys mode): the prune is skipped. */
  inUse?: () => boolean;
}

export interface RouteCacheCleanupConfig {
  /** Lists and deletes route entries. */
  bucket: BucketRef;
  /** Reads and writes the job object, with preconditions. */
  jobBucket: BucketRef;
  jobKey: string;
  /**
   * Holds a prune's removals from when they are decided until the keys of
   * pages cached meanwhile are added back, so a later run can finish them.
   */
  removalsKey: string;
  /** e.g. `route-cache/`, with the environment prefix. */
  prefix: string;
  /** Generation stamped on a listed object (its custom metadata), or undefined. */
  generationOf: (file: File) => unknown;
  concurrency: () => number;
  /** Send the purge the job owes: `purgeKey` when given, else the whole CDN. Resolves to whether it worked. */
  purge?: (purgeKey: string | undefined) => Promise<boolean>;
  tagsMap: CleanupTagsMap;
  /** What an operator can do about failed deletes, from their error labels. */
  failureHints?: (labels: string[]) => string[];
  log: Logger;
  /** @internal Test hooks. */
  now?: () => number;
  owner?: string;
  pageSize?: number;
}

/** The job object was replaced (another instance took over, or a newer build created its own job) or removed. */
class LostJobError extends Error {
  constructor() {
    super('the clean-up job was taken over, replaced or removed');
    this.name = 'LostJobError';
  }
}

/** A prune's decided removals: the map's route keys by object name. */
interface PruneRemovals {
  /** The job's `keep` and `createdAt`: together they tell its removals from another job's, also for the same build. */
  keep: string;
  createdAt: number;
  byObject: Record<string, string[]>;
  /** Each object's GCS generation when its removal was decided; `0` when there was none. */
  generations: Record<string, string>;
}

/** What a prune decided: the keys to remove, and the objects' GCS generations then, by object name. */
interface Decided {
  byObject: Map<string, string[]>;
  generations: Map<string, string>;
}

const objectGeneration = (file: File) => String(file.metadata?.generation ?? 0);

/**
 * Whether `removals` were saved by a run of `job`, not by a run of another
 * job, even a job for the same build.
 */
const isJobsRemovals = (removals: PruneRemovals | null, job: CleanupJob): removals is PruneRemovals =>
  removals?.keep === job.keep && removals.createdAt === job.createdAt;

const emptyTotals = (): CleanupTotals => ({
  listed: 0,
  deleted: 0,
  kept: 0,
  changed: 0,
  failed: 0,
  failures: {},
  runs: 0,
  durationMs: 0,
});

const emptyProgress = (): Omit<DeletePrefixProgress, 'lastName'> => ({
  listed: 0,
  deleted: 0,
  skipped: 0,
  changed: 0,
  failed: 0,
  failures: {},
});

/** `base` plus one run's progress and duration. */
function addRun(base: CleanupTotals, run: Omit<DeletePrefixProgress, 'lastName'>, durationMs: number): CleanupTotals {
  const failures = { ...base.failures };
  for (const [label, count] of Object.entries(run.failures)) {
    failures[label] = (failures[label] ?? 0) + count;
  }
  return {
    listed: base.listed + run.listed,
    deleted: base.deleted + run.deleted,
    kept: base.kept + run.skipped,
    changed: base.changed + run.changed,
    failed: base.failed + run.failed,
    failures,
    runs: base.runs,
    durationMs: base.durationMs + durationMs,
  };
}

/**
 * Record that `keep`'s clean-up is pending, replacing another build's job, whose progress does not
 * carry over. A job for `keep` that another instance created is kept, but a failed purge is noted on
 * it with fresh retries, the first after PURGE_RETRY_DELAY_MS (a retry at once would most likely
 * fail too). A job for `keep` created before `replacedBuildAt` was left by an earlier deploy
 * of `keep` (a rollback to a version that ignores the job) and is replaced. Throws on a failed read or write.
 */
export async function createCleanupJob(
  jobBucket: BucketRef,
  jobKey: string,
  keep: string,
  opts: { deleteEntries: boolean; purgePending: boolean; purgeKey?: string; replacedBuildAt?: number; now?: number }
): Promise<'created' | 'exists'> {
  const now = opts.now ?? Date.now();
  const purgeRetryAt = now + PURGE_RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt++) {
    const { value, generation } = await readJsonObject<CleanupJob>(jobBucket, jobKey);
    const exists = value?.keep === keep && value.createdAt >= (opts.replacedBuildAt ?? 0);
    if (exists && (!opts.purgePending || value.purgePending)) {
      return 'exists';
    }
    const purgeKey = opts.purgeKey ? { purgeKey: opts.purgeKey } : {};
    const job: CleanupJob = exists
      ? { ...withoutPurgeKey(value), purgePending: true, purgeRuns: 0, purgeRetryAt, ...purgeKey }
      : {
          keep,
          createdAt: now,
          deleteEntries: opts.deleteEntries,
          ...(opts.purgePending ? { purgePending: true, purgeRetryAt, ...purgeKey } : {}),
          totals: emptyTotals(),
        };
    try {
      await writeJsonObject(jobBucket, jobKey, job, generation);
      return exists ? 'exists' : 'created';
    } catch (error) {
      // Another instance wrote it first: read it again.
      if (!isPreconditionFailure(error) || attempt >= 3) {
        throw error;
      }
    }
  }
}

function withoutPurgeKey(job: CleanupJob): CleanupJob {
  const { purgeKey: _purgeKey, ...rest } = job;
  return rest;
}

export class RouteCacheCleanup {
  private readonly owner: string;
  private readonly now: () => number;
  private running: Promise<void> | null = null;
  private lastCheck = -Infinity;

  constructor(private readonly config: RouteCacheCleanupConfig) {
    this.owner = config.owner ?? `${process.env.K_REVISION ?? 'local'}/${randomUUID()}`;
    this.now = config.now ?? Date.now;
  }

  /**
   * Run the pending clean-up for `keep` in the background, unless this process
   * is already running it or checked within the lock's lifetime (`force`
   * skips that wait). Never rejects; the returned promise is for tests.
   */
  resume(keep: string, opts: { force?: boolean } = {}): Promise<void> {
    if (this.running) {
      return this.running;
    }
    if (!opts.force && this.now() - this.lastCheck < LOCK_TTL_MS) {
      return Promise.resolve();
    }
    this.lastCheck = this.now();
    this.running = this.run(keep)
      .catch((error) => {
        // Each instance checks about once a minute, so during a GCS outage
        // every instance would log an error every minute. A permission problem
        // does not go away on its own, so a permission problem is logged
        // as an error.
        const message = 'Could not take the route cache clean-up job; the next check retries it:';
        if (isDenied([errorLabel(error)])) {
          this.config.log.error(message, error);
        } else {
          this.config.log.warn(message, error);
        }
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** The run in progress in this process, if any. @internal */
  get current(): Promise<void> | null {
    return this.running;
  }

  private async run(keep: string): Promise<void> {
    const { jobKey, log } = this.config;
    const jobBucket = await this.config.jobBucket;
    const location = `gs://${jobBucket.name}/${jobKey}`;

    const acquired = await this.acquire(keep);
    if (!acquired) {
      return;
    }
    let { job, generation } = acquired;
    const started = this.now();
    let lastRenew = started;
    let lastProgressLog = started;
    const purgeAttempt = `attempt ${(job.purgeRuns ?? 0) + 1} of ${MAX_PURGE_RUNS}`;
    if (job.pruned && job.purgePending) {
      log.warn(`Route cache clean-up for build ${keep}: retrying the CDN purge (${purgeAttempt})`);
    } else if (job.totals.runs === 1) {
      log.warn(`Route cache clean-up for build ${keep} started`);
    } else {
      const from = job.deleted || !job.deleteEntries ? this.tagsMapStep(false) : `after ${job.cursor ?? 'the start'}`;
      log.warn(`Route cache clean-up for build ${keep} resumed, ${from} (run ${job.totals.runs})`);
    }

    // Totals from earlier runs, fixed for this run; every write records them plus this run's progress.
    const base = job.totals;
    let progress = emptyProgress();
    let cursor = job.cursor;
    const totals = () => addRun(base, progress, this.now() - started);

    // Take the job as stored now, which must still be ours: another instance
    // of this build may have noted a failed purge on the job
    // (createCleanupJob), which is kept. Any other change, or the job's
    // removal, means this run lost the job.
    const adopt = async () => {
      const { value, generation: current } = await readJsonObject<CleanupJob>(jobBucket, jobKey);
      if (value?.owner !== this.owner || value.keep !== keep) {
        throw new LostJobError();
      }
      if (value.purgePending && !job.purgePending) {
        job = {
          ...withoutPurgeKey(job),
          purgePending: true,
          purgeRuns: value.purgeRuns,
          purgeRetryAt: value.purgeRetryAt,
          ...(value.purgeKey ? { purgeKey: value.purgeKey } : {}),
        };
      }
      generation = current;
    };

    // Write the job at the generation this run holds, then read the job's new generation.
    const renew = async (update: Partial<CleanupJob> = {}) => {
      for (let attempt = 1; ; attempt++) {
        job = { ...job, ...update, cursor, totals: totals(), expiresAt: this.now() + LOCK_TTL_MS };
        try {
          await writeJsonObject(jobBucket, jobKey, job, generation);
          break;
        } catch (error) {
          if (!isPreconditionFailure(error)) {
            throw error;
          }
          if (attempt >= 3) {
            throw new LostJobError();
          }
          await adopt();
        }
      }
      await adopt();
      lastRenew = this.now();
      if (lastRenew - lastProgressLog >= PROGRESS_LOG_INTERVAL_MS && !job.pruned) {
        lastProgressLog = lastRenew;
        logProgress();
      }
    };
    const logProgress = () => {
      const t = job.totals;
      const status =
        job.deleteEntries && !job.deleted
          ? `deleted ${t.deleted} objects of earlier builds so far (${t.listed} listed, ${t.kept} of this ` +
            `build kept), up to ${cursor ?? 'the start'}`
          : job.deleteEntries
            ? `deleted ${t.deleted} objects of earlier builds, ${this.tagsMapStep(false)}`
            : `nothing deleted (CACHE_BUILD_INVALIDATION=off), ${this.tagsMapStep(false)}`;
      log.warn(`Route cache clean-up for build ${keep}: ${status}, in run ${t.runs}`);
    };
    // Mid-page renewals record the previous page's cursor, so the page's end records its own.
    let renewedInPage = false;
    const renewIfDue = async () => {
      if (this.now() - lastRenew >= RENEW_INTERVAL_MS) {
        await renew();
        renewedInPage = true;
      }
    };
    // Give up the lock, keeping the progress, so a later instance resumes
    // without waiting for the lock to expire.
    const release = (update: Partial<CleanupJob> = {}) =>
      writeJsonObject(
        jobBucket,
        jobKey,
        { ...job, ...update, cursor, totals: totals(), owner: undefined, expiresAt: 0 },
        generation
      );

    // Throws LostJobError once another instance took, replaced or removed the job.
    const verify = async () => {
      let metadata;
      try {
        [metadata] = await jobBucket.file(jobKey).getMetadata();
      } catch (error) {
        if (isNotFound(error)) {
          throw new LostJobError();
        }
        throw error;
      }
      if (String(metadata.generation) !== String(generation)) {
        await adopt();
      }
    };
    // As verify, but renews the lock instead when a renewal is due.
    const check = async () => {
      if (this.now() - lastRenew >= RENEW_INTERVAL_MS) {
        await renew();
        return;
      }
      await verify();
    };

    try {
      if (job.purgePending && this.config.purge && (job.purgeRetryAt ?? 0) > this.now()) {
        // Not due yet: this run still deletes and prunes, and a later run retries the purge.
      } else if (job.purgePending && this.config.purge) {
        const purgeRuns = (job.purgeRuns ?? 0) + 1;
        if (await this.config.purge(job.purgeKey)) {
          log.warn(`CDN purge for build ${keep}, which failed when the build was recorded, has now been sent`);
          await renew({ purgePending: false, purgeRuns });
        } else if (purgeRuns >= MAX_PURGE_RUNS) {
          log.error(
            `CDN purge for build ${keep} failed again (${purgeRuns} background attempts); giving up. Pages from ` +
              `the previous build stay in the CDN until they expire or the site's edge cache is cleared.`
          );
          await renew({ purgePending: false, purgeRuns });
        } else {
          await renew({ purgeRuns, purgeRetryAt: this.now() + PURGE_RETRY_DELAY_MS * 2 ** (purgeRuns - 1) });
        }
      } else if (job.purgePending) {
        // This instance has no edge cache clearer; keeping the purge owed would hold the job open on every run.
        log.warn(
          `CDN purge for build ${keep}, which failed when the build was recorded, is dropped: this instance has ` +
            `no edge cache clearer (OUTBOUND_PROXY_ENDPOINT is not set)`
        );
        await renew({ purgePending: false });
      }

      if (job.deleteEntries && !job.deleted) {
        try {
          const result = await deletePrefix(this.config.bucket, this.config.prefix, {
            concurrency: this.config.concurrency(),
            pageSize: this.config.pageSize,
            startAfter: cursor,
            ifUnchanged: true,
            shouldDelete: (file) => this.config.generationOf(file) !== keep,
            // A newer build replaces the job before its instances serve, so a page holding their entries
            // is listed after the replacement, and this check stops the run before the page's deletes.
            // Not a renewal: renewals record the cursor and counts at a page's end.
            onListed: verify,
            // A page can take longer than the lock lasts (throttling, low concurrency).
            onBatch: renewIfDue,
            onPage: async ({ lastName, ...counts }) => {
              progress = counts;
              cursor = lastName;
              if (renewedInPage) {
                renewedInPage = false;
                await renew();
              } else {
                await check();
              }
            },
          });
          progress = result;
        } catch (error) {
          if (error instanceof ListPrefixError && error.progress) {
            progress = error.progress;
          }
          throw error;
        }
        cursor = undefined;
        await renew({ deleted: true });
      }

      if (!job.pruned) {
        await this.pruneTagsMap(job, check);
        await renew({ pruned: true });
        // Only this job's: by now a newer build may have replaced the job and saved its own.
        const { value: removals, generation: removalsGeneration } = await readJsonObject<PruneRemovals>(
          jobBucket,
          this.config.removalsKey
        );
        if (isJobsRemovals(removals, job)) {
          await jobBucket
            .file(this.config.removalsKey)
            .delete({ ifGenerationMatch: removalsGeneration } as DeleteFileOptions)
            .catch(() => {}); // left behind, no later run of this job reads it
        }
      }

      // Everything else is done; a later run retries the purge.
      const leaveOwedPurge = async () => {
        await release();
        const done = job.deleteEntries ? 'entries deleted' : 'nothing deleted (CACHE_BUILD_INVALIDATION=off)';
        const retryAt = new Date(job.purgeRetryAt ?? this.now()).toISOString();
        log.warn(
          `Route cache clean-up for build ${keep}: ${done} and ${this.tagsMapStep(true)}; the CDN purge is still owed ` +
            `(${job.purgeRuns ?? 0} of ${MAX_PURGE_RUNS} background attempts made) and a run from ${retryAt} ` +
            `retries it`
        );
      };
      if (job.purgePending) {
        await leaveOwedPurge();
        return;
      }

      const final = totals();
      const removed = await jobBucket
        .file(jobKey)
        .delete({ ifGenerationMatch: generation } as DeleteFileOptions)
        .then(
          () => true,
          (error: unknown) => {
            if (isNotFound(error)) {
              return true;
            }
            if (isPreconditionFailure(error)) {
              return false;
            }
            throw error;
          }
        );
      if (!removed) {
        // The job changed since this run's last write: the run lost the job,
        // unless another instance only noted a failed purge on the job.
        await adopt();
        if (!job.purgePending) {
          throw new LostJobError();
        }
        await leaveOwedPurge();
        return;
      }
      this.report(keep, job.deleteEntries, final);
    } catch (error) {
      if (error instanceof LostJobError) {
        // Deletes of a page interrupted mid-way are not in `progress` yet.
        log.warn(
          `Route cache clean-up for build ${keep} stopped: ${error.message} (${location}); ` +
            `this run deleted at least ${progress.deleted} objects`
        );
        return;
      }
      const reason = error instanceof ListPrefixError ? error.message : `${errorLabel(error)}: ${errorMessage(error)}`;
      let released = true;
      try {
        await release();
      } catch {
        released = false; // the lock expires on its own, and the job keeps its last renewal's cursor
      }
      const labels = [errorLabel(error instanceof ListPrefixError ? error.reason : error)];
      const when = released ? 'the next run' : 'the next run, once the lock expires,';
      const next = job.pruned
        ? `${when} finishes it`
        : job.deleted || !job.deleteEntries
          ? `${when} ${this.tagsMapInUse() ? 'prunes the tags map' : 'finishes it'}`
          : released
            ? `${when} resumes it after ${cursor ?? 'the start'}`
            : `${when} resumes it from the last recorded object`;
      // Failed deletes are counted, not thrown, so a run never stops on a
      // failed delete; only a denied listing gets a hint.
      const hints =
        error instanceof ListPrefixError && isDenied(labels) ? (this.config.failureHints?.(labels) ?? []) : [];
      const text = [
        `Route cache clean-up for build ${keep} stopped (${reason}); ${next}. Objects left behind are not served.`,
        ...hints,
      ].join(' ');
      // A permission problem stops every run the same way, so the bucket only grows until someone fixes it.
      if (isDenied(labels)) {
        log.error(text);
      } else {
        log.warn(text);
      }
    }
  }

  /**
   * Remove the tags map's route keys whose entries are not `keep`'s. Each key
   * is decided as the listing reaches its object's name; the decisions are
   * saved, then removed in one write. A page cached after its key was decided,
   * by this build or a newer build that replaced the job, does not change the
   * map (the key is still there), so a second listing adds back every decided
   * key whose object changed since. Later runs use the saved decisions, as the
   * map may no longer have their keys.
   */
  private async pruneTagsMap(job: CleanupJob, check: () => Promise<void>): Promise<void> {
    const { tagsMap, jobBucket, removalsKey } = this.config;
    if (!this.tagsMapInUse()) {
      this.config.log.debug(`Leaving ${tagsMap.location} as it is: keys mode does not write it`);
      return;
    }
    const { keep } = job;
    const fromSaved = (saved: PruneRemovals): Decided => ({
      byObject: new Map(Object.entries(saved.byObject)),
      generations: new Map(Object.entries(saved.generations ?? {})),
    });
    const { value: saved, generation: savedGeneration } = await readJsonObject<PruneRemovals>(jobBucket, removalsKey);
    let decided: Decided;
    if (isJobsRemovals(saved, job)) {
      decided = fromSaved(saved);
    } else {
      decided = await this.decideRemovals(keep, check);
      if (decided.byObject.size > 0) {
        const removals: PruneRemovals = {
          keep,
          createdAt: job.createdAt,
          byObject: Object.fromEntries(decided.byObject),
          generations: Object.fromEntries(decided.generations),
        };
        try {
          // Replaces only what was read: another run's decision saved meanwhile stays.
          await writeJsonObject(jobBucket, removalsKey, removals, savedGeneration);
        } catch (error) {
          if (!isPreconditionFailure(error)) {
            throw error;
          }
          const { value: theirs } = await readJsonObject<PruneRemovals>(jobBucket, removalsKey);
          if (!isJobsRemovals(theirs, job)) {
            await check(); // another job's: this job was most likely replaced
            throw error;
          }
          decided = fromSaved(theirs);
        }
        await check();
      }
    }
    const removedByObject = decided.byObject;
    const removedKeys = [...removedByObject.values()].flat();
    const removed = removedKeys.length;
    if (removed === 0) {
      return;
    }
    await tagsMap.remove(removedKeys);
    if (!(await tagsMap.flush())) {
      throw new Error(`removing ${removed} route keys from ${tagsMap.location} is not stored yet`);
    }

    // Once the removals are stored, a run adds back even after losing the job:
    // the removals may have been written to tags.json after the instance that
    // took over added keys back. Adding back only adds keys, so adding back
    // needs no lock.
    let lost: LostJobError | undefined;
    const checkOrNoteLost = async () => {
      if (lost) {
        return;
      }
      try {
        await check();
      } catch (error) {
        if (!(error instanceof LostJobError)) {
          throw error;
        }
        lost = error;
      }
    };
    const cached = new Map<string, string[]>();
    for await (const files of listPrefixPages(this.config.bucket, this.config.prefix, this.config.pageSize)) {
      for (const file of files) {
        const keys = removedByObject.get(file.name);
        if (
          keys &&
          (this.config.generationOf(file) === keep || objectGeneration(file) !== decided.generations.get(file.name))
        ) {
          cached.set(file.name, keys);
        }
      }
      await checkOrNoteLost();
    }
    // A later run removes the saved keys again, then adds these back again.
    let restored = 0;
    if (cached.size > 0) {
      restored = await tagsMap.restore(cached);
      if (!(await tagsMap.flush())) {
        throw new Error(
          `adding back ${restored} route keys of pages cached during the prune to ${tagsMap.location} is not ` +
            `stored yet`
        );
      }
    }
    if (lost) {
      throw lost;
    }
    this.config.log.warn(
      `Removed ${removed - restored} route keys of earlier builds from ${tagsMap.location}` +
        (restored > 0 ? ` (and added back ${restored} whose pages were cached during the prune)` : '')
    );
  }

  /** The map's route keys whose object is gone or not `keep`'s, by object name. */
  private async decideRemovals(keep: string, check: () => Promise<void>): Promise<Decided> {
    const keysByObject = await this.config.tagsMap.routeKeysByObject();
    // Listings return names in this order (they are ASCII).
    const names = [...keysByObject.keys()].sort();
    const decided: Decided = { byObject: new Map(), generations: new Map() };
    let next = 0;
    // `listed` holds the page's objects that are not `keep`'s, by name.
    const decideUpTo = (lastListed: string | undefined, kept: Set<string>, listed: Map<string, File>) => {
      while (next < names.length && (lastListed === undefined || names[next] <= lastListed)) {
        const name = names[next];
        if (!kept.has(name)) {
          decided.byObject.set(name, keysByObject.get(name)!);
          const file = listed.get(name);
          decided.generations.set(name, file ? objectGeneration(file) : '0');
        }
        next++;
      }
    };

    for await (const files of listPrefixPages(this.config.bucket, this.config.prefix, this.config.pageSize)) {
      const kept = new Set<string>();
      const listed = new Map<string, File>();
      for (const file of files) {
        if (this.config.generationOf(file) === keep) {
          kept.add(file.name);
        } else {
          listed.set(file.name, file);
        }
      }
      if (files.length > 0) {
        decideUpTo(files.at(-1)!.name, kept, listed);
      }
      await check();
    }
    // Names after the last listed one have no object at all.
    decideUpTo(undefined, new Set(), new Map());
    return decided;
  }

  /**
   * Take the lock on `keep`'s job, or null when there is none, the job is
   * another build's, or the lock is held.
   */
  private async acquire(keep: string): Promise<{ job: CleanupJob; generation: string | number } | null> {
    const { jobKey, log } = this.config;
    const jobBucket = await this.config.jobBucket;
    const { value, generation } = await readJsonObject<CleanupJob>(jobBucket, jobKey);
    if (!value) {
      if (String(generation) !== '0') {
        // Not valid JSON: no run can resume the job, so the job object is
        // removed; the next deploy deletes what the job left behind.
        log.warn(`Route cache clean-up job ${jobKey} is not valid JSON; removing it`);
        await jobBucket
          .file(jobKey)
          .delete({ ifGenerationMatch: generation } as DeleteFileOptions)
          .catch(() => {});
      }
      return null;
    }
    if (value.keep !== keep) {
      log.debug(`Route cache clean-up job is for build ${value.keep}, not ${keep}; leaving it`);
      return null;
    }
    if (value.pruned && value.purgePending && (value.purgeRetryAt ?? 0) > this.now()) {
      // Only the purge is left, and the purge is not due: taking the lock
      // would only write the job.
      log.debug(`Route cache clean-up for build ${keep}: the CDN purge retry is not due yet`);
      return null;
    }
    if (value.owner && value.owner !== this.owner && (value.expiresAt ?? 0) > this.now()) {
      log.debug(`Route cache clean-up for build ${keep} is running on ${value.owner}`);
      return null;
    }
    const expiredOwner = value.owner && value.owner !== this.owner ? value.owner : undefined;
    const totals = { ...emptyTotals(), ...value.totals };
    totals.runs++;
    const job: CleanupJob = {
      ...value,
      totals,
      owner: this.owner,
      expiresAt: this.now() + LOCK_TTL_MS,
    };
    try {
      await writeJsonObject(jobBucket, jobKey, job, generation);
    } catch (error) {
      if (isPreconditionFailure(error)) {
        return null; // another instance took it first
      }
      throw error;
    }
    const reread = await readJsonObject<CleanupJob>(jobBucket, jobKey);
    if (reread.value?.owner !== this.owner) {
      return null;
    }
    if (expiredOwner) {
      log.warn(`Route cache clean-up lock held by ${expiredOwner} expired; took it over`);
    }
    return { job: reread.value, generation: reread.generation };
  }

  private tagsMapInUse(): boolean {
    return this.config.tagsMap.inUse?.() ?? true;
  }

  /** The tags map step, as logs describe it. */
  private tagsMapStep(done: boolean): string {
    if (!this.tagsMapInUse()) {
      return done ? 'tags map left as it is (keys mode)' : 'leaving the tags map as it is (keys mode)';
    }
    return done ? 'tags map pruned' : 'pruning the tags map';
  }

  private report(keep: string, deleteEntries: boolean, t: CleanupTotals): void {
    const runs = `in ${t.durationMs}ms over ${t.runs} run${t.runs === 1 ? '' : 's'}`;
    if (!deleteEntries) {
      this.config.log.warn(
        `Route cache clean-up for build ${keep} finished: nothing deleted (CACHE_BUILD_INVALIDATION=off), ` +
          `${this.tagsMapStep(true)}, ${runs}`
      );
      return;
    }
    // `deleted` includes objects already gone (404).
    const summary =
      `Route cache clean-up for build ${keep} finished: deleted ${t.deleted} objects of earlier builds ` +
      `(${t.listed} listed, ${t.kept} of this build kept, ${t.changed} rewritten during the delete kept), ` +
      `${t.failed} failed, ${runs}`;
    if (t.failed === 0) {
      this.config.log.warn(summary);
      return;
    }
    const text = [
      `${summary} (${describeFailures(t.failures)}). The objects left behind are not served; the next ` +
        `deploy deletes them.`,
      ...(this.config.failureHints?.(Object.keys(t.failures)) ?? []),
    ].join(' ');
    if (isDenied(Object.keys(t.failures))) {
      this.config.log.error(text);
    } else {
      this.config.log.warn(text);
    }
  }
}
