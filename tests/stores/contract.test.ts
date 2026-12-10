import { describe, it, expect, vi } from 'vitest';
import { FakeBucket } from '../helpers/fake-bucket.js';
import { GcsBuildMetaStore, GcsRevalidationStore, GcsUseCacheTagStore } from '../../src/stores/gcs.js';
import {
  InMemoryBuildMetaStore,
  InMemoryRevalidationStore,
  InMemoryUseCacheTagStore,
} from '../../src/stores/memory.js';
import { buildMetaStoreContract, revalidationStoreContract, useCacheTagStoreContract } from './contract.js';

const REVALIDATIONS = 'cache/tags/revalidations.json';
const BUILD_META = 'build-meta.json';
const TAGS = 'use-cache/_tags.json';

const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

revalidationStoreContract('GCS', () => {
  const bucket = new FakeBucket();
  return {
    open: () => new GcsRevalidationStore(bucket as any, REVALIDATIONS),
    seed: (contents) => bucket.putJson(REVALIDATIONS, contents),
  };
});

revalidationStoreContract('in memory', () => {
  let store = new InMemoryRevalidationStore();
  return {
    open: () => store,
    seed: (contents) => {
      store = new InMemoryRevalidationStore(contents);
    },
  };
});

buildMetaStoreContract('GCS', () => {
  const bucket = new FakeBucket();
  return { open: () => new GcsBuildMetaStore(bucket as any, BUILD_META, log()) };
});

buildMetaStoreContract('in memory', () => {
  const store = new InMemoryBuildMetaStore();
  return { open: () => store };
});

useCacheTagStoreContract('GCS', () => {
  const bucket = new FakeBucket();
  return { open: () => new GcsUseCacheTagStore(bucket as any, bucket as any, TAGS, log()) };
});

useCacheTagStoreContract('in memory', () => {
  const store = new InMemoryUseCacheTagStore();
  return { open: () => store };
});

/** Counts each GCS call by method and object name, e.g. `download build-meta.json`. */
function countingBucket(bucket: FakeBucket) {
  const calls: string[] = [];
  const counted = {
    name: bucket.name,
    file(name: string, options?: { generation?: string | number }) {
      const file = bucket.file(name, options);
      const wrap =
        <A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
        (...args: A) => {
          calls.push(`${method} ${name}`);
          return fn(...args);
        };
      return {
        ...file,
        exists: wrap('exists', file.exists),
        getMetadata: wrap('getMetadata', file.getMetadata),
        download: wrap('download', file.download),
        save: wrap('save', file.save),
        delete: wrap('delete', file.delete),
      };
    },
  };
  return { counted, calls };
}

// The GCS stores replace code that made these calls; a change here changes what a site is billed.
describe('GCS stores: requests per operation', () => {
  it('RevalidationStore', async () => {
    const fake = new FakeBucket();
    const { counted, calls } = countingBucket(fake);
    const store = new GcsRevalidationStore(counted as any, REVALIDATIONS);
    const R = REVALIDATIONS;

    await store.version();
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`]);

    await store.record({ posts: { expired: 1, at: 1 } });
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`, `save ${R}`]);

    await store.record({ users: { expired: 1, at: 1 } });
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`, `download ${R}`, `save ${R}`]);

    await store.record({ users: { expired: 1, at: 0 } }); // nothing newer
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`, `download ${R}`]);

    await store.load();
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`, `download ${R}`]);

    expect(await store.prune(2, ['posts'])).toBe(1);
    expect(calls.splice(0)).toEqual([`getMetadata ${R}`, `download ${R}`, `save ${R}`]);
  });

  it('RevalidationStore retries a write another instance got in first', async () => {
    const fake = new FakeBucket();
    const { counted, calls } = countingBucket(fake);
    const store = new GcsRevalidationStore(counted as any, REVALIDATIONS);
    fake.failWrites.set(REVALIDATIONS, { code: 412, times: 1 });

    await store.record({ posts: { expired: 1, at: 1 } });

    expect(calls.filter((call) => call.startsWith('save'))).toHaveLength(2);
    expect(fake.json(REVALIDATIONS)).toEqual({ posts: { expired: 1, at: 1 } });
  });

  it('BuildMetaStore', async () => {
    const { counted, calls } = countingBucket(new FakeBucket());
    const store = new GcsBuildMetaStore(counted as any, BUILD_META, log());

    await store.read();
    await store.write({ buildId: 'a', timestamp: 1 });
    await store.read();
    expect(calls).toEqual([`download ${BUILD_META}`, `save ${BUILD_META}`, `download ${BUILD_META}`]);
  });

  it('UseCacheTagStore loads through the entries client and updates through the tags client', async () => {
    const fake = new FakeBucket();
    const entries = countingBucket(fake);
    const tags = countingBucket(fake);
    const store = new GcsUseCacheTagStore(entries.counted as any, tags.counted as any, TAGS, log());

    await store.load();
    expect(entries.calls.splice(0)).toEqual([`exists ${TAGS}`]);

    await store.update(new Map([['posts', 1]]));
    expect(tags.calls.splice(0)).toEqual([`getMetadata ${TAGS}`, `save ${TAGS}`]);

    await store.update(new Map([['posts', 1]])); // already stored
    expect(tags.calls.splice(0)).toEqual([`getMetadata ${TAGS}`, `download ${TAGS}`]);

    await store.load();
    expect(entries.calls.splice(0)).toEqual([`exists ${TAGS}`, `download ${TAGS}`]);
  });
});

describe('GCS stores: stored data', () => {
  it('keeps the object formats', async () => {
    const bucket = new FakeBucket();
    await new GcsRevalidationStore(bucket as any, REVALIDATIONS).record({ posts: { stale: 1, expired: 2, at: 3 } });
    await new GcsBuildMetaStore(bucket as any, BUILD_META, log()).write({ buildId: 'a', timestamp: 1, builtAt: 0 });
    await new GcsUseCacheTagStore(bucket as any, bucket as any, TAGS, log()).update(new Map([['posts', 5]]));

    expect(bucket.objects.get(REVALIDATIONS)?.data).toBe('{"posts":{"stale":1,"expired":2,"at":3}}');
    expect(bucket.objects.get(BUILD_META)?.data).toBe('{"buildId":"a","timestamp":1,"builtAt":0}');
    expect(bucket.objects.get(TAGS)?.data).toBe('{"posts":5}');
  });

  it.each(['not json', 'null', '42'])(
    'reads build metadata stored as %j as an unknown build, with a warning',
    async (data) => {
      const bucket = new FakeBucket();
      bucket.objects.set(BUILD_META, { data, generation: 1 });
      const logger = log();

      expect(await new GcsBuildMetaStore(bucket as any, BUILD_META, logger).read()).toEqual({
        buildId: '',
        timestamp: 0,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Stored build metadata is not a JSON object; treating it as a different build'
      );
    }
  );

  it('reads revalidations stored as invalid JSON as none, so a record replaces them', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set(REVALIDATIONS, { data: 'not json', generation: 1 });
    const store = new GcsRevalidationStore(bucket as any, REVALIDATIONS);

    expect((await store.load()).revalidations).toEqual({});
    await store.record({ posts: { expired: 1, at: 1 } });
    expect(bucket.json(REVALIDATIONS)).toEqual({ posts: { expired: 1, at: 1 } });
  });

  it('throws when the tag timestamps are not valid JSON', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set(TAGS, { data: 'not json', generation: 1 });
    await expect(new GcsUseCacheTagStore(bucket as any, bucket as any, TAGS, log()).load()).rejects.toThrow();
  });
});
