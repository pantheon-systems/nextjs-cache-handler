import { describe, it, expect, beforeEach, vi, afterEach, type MockInstance } from 'vitest';
import { tagsManifest } from 'next/dist/server/lib/incremental-cache/tags-manifest.external.js';
import {
  SharedRevalidations,
  resetSharedRevalidationsForTests,
  resolveRevalidationsMaxAgeDays,
  resolveTagsRefreshIntervalMs,
} from '../../src/utils/shared-revalidations.js';
import { getTagRevalidation } from '../../src/utils/tags-manifest.js';
import { hasStaleTags } from '../helpers/next-version.js';
import { FakeBucket } from '../helpers/fake-bucket.js';

const KEY = 'cache/tags/revalidations.json';

// Two stores on one bucket simulate two instances; tagsManifest is
// cleared before each read so a test sees only what that store applied.
describe('SharedRevalidations', () => {
  let bucket: FakeBucket;
  const store = (config = {}) => new SharedRevalidations(bucket as any, KEY, { refreshIntervalMs: 1000, ...config });

  beforeEach(() => {
    bucket = new FakeBucket();
    tagsManifest.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    tagsManifest.clear();
  });

  it("applies another instance's revalidation to tagsManifest", async () => {
    await store().record({ posts: { expired: 1000, at: 1000 } });
    tagsManifest.clear();

    await store().refresh();

    expect(getTagRevalidation('posts')).toEqual({ expired: 1000 });
  });

  it('keeps the latest revalidation of a tag, even when it expires sooner', async () => {
    // A soft revalidation with a far expiry, then a hard one: the hard one wins.
    await store().record({ posts: { stale: 1000, expired: 999_999, at: 1000 } });
    await store().record({ posts: { stale: 1000, expired: 2000, at: 2000 } });
    tagsManifest.clear();

    await store().refresh();

    // Next.js 15 keeps one timestamp per tag: the expiry.
    expect(getTagRevalidation('posts')).toEqual(hasStaleTags ? { stale: 1000, expired: 2000 } : { expired: 2000 });
  });

  it('merges concurrent writers instead of overwriting', async () => {
    const a = store();
    const b = store();
    await Promise.all([a.record({ posts: { expired: 1, at: 1 } }), b.record({ users: { expired: 2, at: 2 } })]);

    expect(Object.keys(bucket.json(KEY) as object).sort()).toEqual(['posts', 'users']);
  });

  it('reads at most once per interval unless forced', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const reader = store();
    await reader.refresh();
    const recorded = store().record({ posts: { expired: 1, at: 1 } });
    await vi.advanceTimersByTimeAsync(300); // batching window
    await recorded;

    await reader.refresh();
    expect(reader.get('posts')).toBeUndefined();

    await reader.refresh(true);
    expect(reader.get('posts')).toEqual({ expired: 1, at: 1 });
  });

  it('retries a rate-limited write until it is stored', async () => {
    vi.useFakeTimers();
    bucket.failWrites.set(KEY, { code: 429, times: 2 });

    const recorded = store().record({ posts: { expired: 1, at: 1 } });
    await vi.runAllTimersAsync();

    expect(await recorded).toBe(true);
    expect(bucket.json(KEY)).toEqual({ posts: { expired: 1, at: 1 } });
  });

  it('gives up after the timeout and stores the entry on a later refresh', async () => {
    vi.useFakeTimers();
    bucket.failWrites.set(KEY, { code: 503, times: 1_000 });
    const writer = store({ recordTimeoutMs: 3000 });

    const recorded = writer.record({ posts: { expired: 1, at: 1 } });
    await vi.runAllTimersAsync();
    expect(await recorded).toBe(false);
    // Still applied locally.
    expect(getTagRevalidation('posts')).toEqual({ expired: 1 });

    bucket.failWrites.delete(KEY);
    await writer.refresh(true);
    await vi.runAllTimersAsync();
    expect(bucket.json(KEY)).toEqual({ posts: { expired: 1, at: 1 } });
  });

  it('runs whenStored callbacks once a delayed write is stored', async () => {
    vi.useFakeTimers();
    bucket.failWrites.set(KEY, { code: 503, times: 1_000 });
    const writer = store({ recordTimeoutMs: 2000 });
    const recorded = writer.record({ posts: { expired: 1, at: 1 } });
    await vi.runAllTimersAsync();
    expect(await recorded).toBe(false);

    const onStored = vi.fn();
    writer.whenStored(['posts'], onStored);
    expect(onStored).not.toHaveBeenCalled();

    bucket.failWrites.delete(KEY);
    await writer.refresh(true);
    await vi.runAllTimersAsync();
    expect(onStored).toHaveBeenCalledOnce();
  });

  it('runs whenStored callbacks at once for tags already stored', () => {
    const onStored = vi.fn();
    store().whenStored(['posts'], onStored);
    expect(onStored).toHaveBeenCalledOnce();
  });

  it('ignores malformed stored entries and overwrites them', async () => {
    bucket.putJson(KEY, { posts: ['not', 'a', 'revalidation'], users: { expired: 5 } });
    tagsManifest.set('posts', { expired: 9 });

    await store().refresh();
    expect(tagsManifest.get('posts')).toEqual({ expired: 9 });

    await store().record({ posts: { expired: 10, at: 10 } });
    expect((bucket.json(KEY) as Record<string, unknown>).posts).toEqual({ expired: 10, at: 10 });
  });

  it('stores revalidations an earlier write gave up on at shutdown', async () => {
    vi.useFakeTimers();
    const { getSharedRevalidations, flushSharedRevalidations, resetSharedRevalidationsForTests } =
      await import('../../src/utils/shared-revalidations.js');
    resetSharedRevalidationsForTests();
    bucket.failWrites.set(KEY, { code: 503, times: 1_000 });
    const writer = getSharedRevalidations('test-bucket', bucket as any, KEY);
    const recorded = writer.record({ posts: { expired: 1, at: 1 } });
    await vi.runAllTimersAsync();
    expect(await recorded).toBe(false);

    bucket.failWrites.delete(KEY);
    const flushed = flushSharedRevalidations(8000);
    await vi.runAllTimersAsync();
    expect(await flushed).toBe(true);
    expect(bucket.json(KEY)).toEqual({ posts: { expired: 1, at: 1 } });
    resetSharedRevalidationsForTests();
  });

  describe('prune', () => {
    beforeEach(() => {
      bucket.putJson(KEY, {
        old: { expired: 100, at: 100 },
        recent: { expired: 300, at: 300 },
        broken: ['not a revalidation'],
      });
    });

    it('removes revalidations older than the cutoff after beforeRemove has run', async () => {
      const seen: unknown[] = [];
      const removed = await store().prune(200, async (tags) => {
        seen.push(tags.sort(), Object.keys(bucket.json(KEY) as object).sort());
      });

      expect(removed).toBe(2);
      // beforeRemove got the stale tags while they were still stored.
      expect(seen).toEqual([
        ['broken', 'old'],
        ['broken', 'old', 'recent'],
      ]);
      expect(bucket.json(KEY)).toEqual({ recent: { expired: 300, at: 300 } });
    });

    it('removes nothing when beforeRemove fails', async () => {
      await expect(
        store().prune(200, async () => {
          throw new Error('fetch cache unavailable');
        })
      ).rejects.toThrow('fetch cache unavailable');

      expect(Object.keys(bucket.json(KEY) as object).sort()).toEqual(['broken', 'old', 'recent']);
    });

    it('keeps a tag revalidated again while pruning', async () => {
      await store().prune(200, async () => {
        bucket.putJson(KEY, { ...(bucket.json(KEY) as object), old: { expired: 400, at: 400 } });
      });

      expect(bucket.json(KEY)).toEqual({ old: { expired: 400, at: 400 }, recent: { expired: 300, at: 300 } });
    });

    it('removes only malformed entries when the cutoff predates all entries', async () => {
      const beforeRemove = vi.fn();
      expect(await store().prune(50, beforeRemove)).toBe(1);
      expect(beforeRemove).toHaveBeenCalledWith(['broken']);
      expect(Object.keys(bucket.json(KEY) as object).sort()).toEqual(['old', 'recent']);
    });

    it('does nothing when every entry is newer than the cutoff', async () => {
      bucket.putJson(KEY, { recent: { expired: 300, at: 300 } });
      const beforeRemove = vi.fn();
      expect(await store().prune(50, beforeRemove)).toBe(0);
      expect(beforeRemove).not.toHaveBeenCalled();
    });

    it('removes revalidations older than the cutoff without a beforeRemove', async () => {
      expect(await store().prune(200)).toBe(2);
      expect(bucket.json(KEY)).toEqual({ recent: { expired: 300, at: 300 } });
    });
  });

  describe('resolveRevalidationsMaxAgeDays', () => {
    let warn: MockInstance;

    beforeEach(() => {
      resetSharedRevalidationsForTests();
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => warn.mockRestore());

    it('defaults to 31 days', () => {
      expect(resolveRevalidationsMaxAgeDays(undefined)).toBe(31);
      expect(resolveRevalidationsMaxAgeDays(' ')).toBe(31);
      expect(warn).not.toHaveBeenCalled();
    });

    it('takes a number of days over the bucket lifecycle without a warning', () => {
      expect(resolveRevalidationsMaxAgeDays('45')).toBe(45);
      expect(resolveRevalidationsMaxAgeDays('30.5')).toBe(30.5);
      expect(warn).not.toHaveBeenCalled();
    });

    it('uses the default, with a warning, for a value that is not a positive number', () => {
      for (const raw of ['soon', '0', '-5']) {
        expect(resolveRevalidationsMaxAgeDays(raw)).toBe(31);
      }
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('CACHE_REVALIDATIONS_MAX_AGE_DAYS="soon" is not a'));
    });

    it('keeps 30 days or less, and warns once per process', () => {
      expect(resolveRevalidationsMaxAgeDays('30')).toBe(30);
      expect(resolveRevalidationsMaxAgeDays('30')).toBe(30);
      expect(resolveRevalidationsMaxAgeDays('7')).toBe(7);

      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("CACHE_REVALIDATIONS_MAX_AGE_DAYS=30 is not more than the cache bucket's 30-day")
      );
    });
  });

  describe('refreshWithin', () => {
    let release: () => void;
    let warn: MockInstance<typeof console.warn>;

    // Holds every getMetadata on the object until release() is called.
    const stallReads = () => {
      let gate = new Promise<void>((resolve) => (release = resolve));
      const file = bucket.file.bind(bucket);
      bucket.file = ((name: string, options?: { generation?: string | number }) => {
        const handle = file(name, options);
        return {
          ...handle,
          getMetadata: async () => {
            await gate;
            return handle.getMetadata();
          },
        };
      }) as typeof bucket.file;
      return () => {
        release();
        gate = Promise.resolve();
      };
    };
    const slowWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes('took over'));

    beforeEach(() => {
      vi.useFakeTimers({ now: 10_000 });
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('waits for a read that completes in time', async () => {
      bucket.putJson(KEY, { posts: { expired: 1, at: 1 } });
      const reader = store();
      expect(await reader.refreshWithin(2000)).toBe(true);
      expect(reader.get('posts')).toEqual({ expired: 1, at: 1 });
      expect(slowWarnings()).toHaveLength(0);
    });

    it('makes reads that join a slow read share its deadline', async () => {
      const reader = store();
      const unstall = stallReads();

      const first = reader.refreshWithin(2000);
      await vi.advanceTimersByTimeAsync(1500);
      let joinedAt = 0;
      const joined = reader.refreshWithin(2000).then((result) => {
        joinedAt = Date.now();
        return result;
      });

      await vi.advanceTimersByTimeAsync(500);
      expect(await first).toBe(false);
      expect(await joined).toBe(false);
      // Waited the 500ms left on the shared deadline, not its own 2000ms.
      expect(joinedAt).toBe(12_000);

      // A read arriving after the deadline goes ahead at once.
      expect(await reader.refreshWithin(2000)).toBe(false);
      unstall();
    });

    it('warns once per streak of slow reads and reports the counts on recovery', async () => {
      const reader = store();
      const unstall = stallReads();

      const first = reader.refreshWithin(2000);
      await vi.advanceTimersByTimeAsync(2000);
      await first;
      await reader.refreshWithin(2000);
      await reader.refreshWithin(2000);
      expect(slowWarnings()).toHaveLength(1);

      unstall();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await reader.refreshWithin(2000)).toBe(true);
      const recovered = warn.mock.calls.filter(([message]) => String(message).includes('recovered after'));
      expect(recovered).toHaveLength(1);
      expect(String(recovered[0][0])).toContain('after 1 slow read(s); 3 cache read(s) were served without them');

      // A later stall starts a new streak.
      stallReads();
      await vi.advanceTimersByTimeAsync(1000);
      const again = reader.refreshWithin(2000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await again).toBe(false);
      expect(slowWarnings()).toHaveLength(2);
      release();
    });

    it('retries an unstored revalidation when a slow read finishes, though cache reads did not wait for it', async () => {
      bucket.failWrites.set(KEY, { code: 503, times: 1_000 });
      const writer = store({ recordTimeoutMs: 3000 });
      const recorded = writer.record({ posts: { expired: 1, at: 1 } });
      await vi.runAllTimersAsync();
      expect(await recorded).toBe(false);
      bucket.failWrites.delete(KEY);

      const unstall = stallReads();
      const read = writer.refreshWithin(2000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await read).toBe(false);

      unstall();
      await vi.runAllTimersAsync();
      expect(bucket.json(KEY)).toEqual({ posts: { expired: 1, at: 1 } });
    });

    it('does not wait when a read is not due', async () => {
      const reader = store();
      await reader.refreshWithin(2000);
      stallReads();
      expect(await reader.refreshWithin(2000)).toBe(true);
      release();
    });
  });

  it('reads CACHE_TAGS_REFRESH_INTERVAL_MS', () => {
    expect(resolveTagsRefreshIntervalMs('')).toBe(1000);
    expect(resolveTagsRefreshIntervalMs('250')).toBe(250);
    expect(resolveTagsRefreshIntervalMs('10')).toBe(100);
    expect(resolveTagsRefreshIntervalMs('nope')).toBe(1000);
  });
});
