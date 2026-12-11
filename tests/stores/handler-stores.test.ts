import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeBucket } from '../helpers/fake-bucket.js';

let bucket: FakeBucket;

vi.mock('@google-cloud/storage', () => ({
  Storage: function Storage() {
    return { bucket: () => bucket };
  },
  Bucket: vi.fn(),
  RETRYABLE_ERR_FN_DEFAULT: () => false,
}));

// Use a real build ID. With a fallback-* generation the build check is a no-op.
vi.mock('../../src/utils/build-detection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/build-detection.js')>()),
  getCacheGenerationId: () => 'test-build',
  isBuildPhase: () => false,
}));

import { tagsManifest } from 'next/dist/server/lib/incremental-cache/tags-manifest.external.js';
import { GcsCacheHandler, resetGcsSharedState } from '../../src/handlers/gcs.js';
import { resetBuildInvalidationCheck } from '../../src/handlers/base.js';
import { UseCacheGcsHandler } from '../../src/handlers/use-cache/gcs.js';
import { getTagRevalidation } from '../../src/utils/tags-manifest.js';
import {
  InMemoryBuildMetaStore,
  InMemoryRevalidationStore,
  InMemoryUseCacheTagStore,
} from '../../src/stores/memory.js';

// The handlers take their stores through the constructor. Next.js passes
// no stores, so the handlers default to GCS.
describe('handlers with injected stores', () => {
  let serverDistDir: string;

  beforeEach(() => {
    bucket = new FakeBucket();
    process.env.CACHE_BUCKET = 'test-bucket';
    resetGcsSharedState();
    resetBuildInvalidationCheck();
    tagsManifest.clear();
    serverDistDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stores-')), 'server');
  });

  afterEach(() => {
    delete process.env.CACHE_BUCKET;
    tagsManifest.clear();
    fs.rmSync(path.dirname(serverDistDir), { recursive: true, force: true });
  });

  it('GcsCacheHandler records the build and revalidations in its stores, not in GCS', async () => {
    const stores = { revalidations: new InMemoryRevalidationStore(), buildMeta: new InMemoryBuildMetaStore() };
    const handler = new GcsCacheHandler({ serverDistDir } as any, stores);

    await handler.get('/page');
    expect(await stores.buildMeta.read()).toMatchObject({ buildId: 'test-build' });

    await handler.revalidateTag('posts');
    expect(Object.keys((await stores.revalidations.load()).revalidations)).toEqual(['posts']);

    expect([...bucket.objects.keys()]).toEqual([]);
  });

  it("GcsCacheHandler applies another instance's revalidation from its store", async () => {
    const revalidations = new InMemoryRevalidationStore();
    await revalidations.record({ posts: { expired: 1000, at: 1000 } });
    const handler = new GcsCacheHandler({ serverDistDir } as any, {
      revalidations,
      buildMeta: new InMemoryBuildMetaStore(),
    });

    await handler.get('/page');

    expect(getTagRevalidation('posts')).toEqual({ expired: 1000 });
  });

  it('GcsCacheHandler detects a new build from its build store', async () => {
    const buildMeta = new InMemoryBuildMetaStore({ buildId: 'previous-build', timestamp: 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await new GcsCacheHandler({ serverDistDir } as any, {
        revalidations: new InMemoryRevalidationStore(),
        buildMeta,
      }).get('/page');
      expect(warn.mock.calls.flat().join('\n')).toContain('New build detected (previous-build -> test-build)');
    } finally {
      warn.mockRestore();
    }
    expect(await buildMeta.read()).toMatchObject({ buildId: 'test-build' });
  });

  it('UseCacheGcsHandler keeps tag timestamps and the build in its stores, not in GCS', async () => {
    const stores = {
      tags: new InMemoryUseCacheTagStore({ remote: 1000 }),
      buildMeta: new InMemoryBuildMetaStore(),
    };
    const handler = new UseCacheGcsHandler({ stores });

    expect(await handler.get('missing', [])).toBeUndefined();
    expect(await stores.buildMeta.read()).toMatchObject({ buildId: 'test-build' });
    expect(await handler.getExpiration(['remote'])).toBe(1000);

    await handler.updateTags(['posts'], []);
    expect(Object.keys((await stores.tags.load()) ?? {}).sort()).toEqual(['posts', 'remote']);

    expect([...bucket.objects.keys()]).toEqual([]);
  });
});
