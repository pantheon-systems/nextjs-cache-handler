import { describe, it, expect } from 'vitest';
import type { BuildMetaStore, RevalidationStore, UseCacheTagStore } from '../../src/stores/types.js';

/**
 * What every implementation of a store must do, run against each
 * implementation in contract.test.ts. A new backend passes these tests before
 * a handler uses it.
 */

/** Opens handles onto one backend; two handles stand in for two instances. */
export interface Backend<Store> {
  open(): Store;
}

export interface RevalidationBackend extends Backend<RevalidationStore> {
  /** Store raw contents, which may hold malformed entries. */
  seed(contents: Record<string, unknown>): void;
}

export function revalidationStoreContract(name: string, create: () => RevalidationBackend): void {
  describe(`RevalidationStore: ${name}`, () => {
    it('has no version and loads nothing when empty', async () => {
      const store = create().open();
      expect(await store.version()).toBeNull();
      expect((await store.load()).revalidations).toEqual({});
    });

    it('loads what was recorded, at the version it reports', async () => {
      const store = create().open();
      await store.record({ posts: { stale: 1, expired: 2, at: 3 } });

      const { revalidations, version } = await store.load();
      expect(revalidations).toEqual({ posts: { stale: 1, expired: 2, at: 3 } });
      expect(version).toEqual(await store.version());
    });

    it('changes version when a record changes what is stored, and only then', async () => {
      const store = create().open();
      await store.record({ posts: { expired: 1, at: 10 } });
      const first = await store.version();

      await store.record({ posts: { expired: 1, at: 5 } }); // older: not stored
      expect(await store.version()).toEqual(first);

      await store.record({ posts: { expired: 1, at: 20 } });
      expect(await store.version()).not.toEqual(first);
    });

    it('keeps the revalidation with the later `at` per tag', async () => {
      const store = create().open();
      await store.record({ posts: { expired: 999, at: 20 }, users: { expired: 1, at: 1 } });
      await store.record({ posts: { expired: 5, at: 10 }, users: { expired: 2, at: 2 } });

      expect((await store.load()).revalidations).toEqual({
        posts: { expired: 999, at: 20 },
        users: { expired: 2, at: 2 },
      });
    });

    it('replaces a malformed entry', async () => {
      const backend = create();
      backend.seed({ posts: 'garbage', users: { expired: 1, at: 1 } });
      const store = backend.open();

      await store.record({ posts: { expired: 2, at: 2 } });

      expect((await store.load()).revalidations).toEqual({
        posts: { expired: 2, at: 2 },
        users: { expired: 1, at: 1 },
      });
    });

    it('passes what was stored before the merge to onLoaded', async () => {
      const store = create().open();
      await store.record({ posts: { expired: 1, at: 1 } });

      const seen: unknown[] = [];
      await store.record({ users: { expired: 2, at: 2 } }, (stored) => seen.push(stored));

      expect(seen.at(-1)).toEqual({ posts: { expired: 1, at: 1 } });
    });

    it('keeps concurrent records from two instances', async () => {
      const backend = create();
      const [a, b] = [backend.open(), backend.open()];

      await Promise.all([
        a.record({ posts: { expired: 1, at: 1 } }),
        b.record({ users: { expired: 2, at: 2 } }),
        a.record({ pages: { expired: 3, at: 3 } }),
      ]);

      expect(Object.keys((await backend.open().load()).revalidations).sort()).toEqual(['pages', 'posts', 'users']);
    });

    it("sees another instance's record", async () => {
      const backend = create();
      await backend.open().record({ posts: { expired: 1, at: 1 } });
      expect((await backend.open().load()).revalidations).toEqual({ posts: { expired: 1, at: 1 } });
    });

    it('prunes the given tags older than the cutoff, and malformed tags', async () => {
      const backend = create();
      backend.seed({
        old: { expired: 1, at: 1 },
        broken: 'garbage',
        recent: { expired: 1, at: 100 },
        notGiven: { expired: 1, at: 1 },
      });
      const store = backend.open();

      expect(await store.prune(50, ['old', 'broken', 'recent'])).toBe(2);
      expect((await store.load()).revalidations).toEqual({
        recent: { expired: 1, at: 100 },
        notGiven: { expired: 1, at: 1 },
      });
    });

    it('keeps a tag revalidated again after it was selected for pruning', async () => {
      const store = create().open();
      await store.record({ posts: { expired: 1, at: 1 } });
      await store.record({ posts: { expired: 1, at: 100 } });

      expect(await store.prune(50, ['posts'])).toBe(0);
      expect((await store.load()).revalidations).toEqual({ posts: { expired: 1, at: 100 } });
    });

    it('changes nothing when there is nothing to prune', async () => {
      const store = create().open();
      expect(await store.prune(50, ['posts'])).toBe(0);
      expect(await store.version()).toBeNull();

      await store.record({ posts: { expired: 1, at: 100 } });
      const version = await store.version();
      expect(await store.prune(50, ['posts', 'users'])).toBe(0);
      expect(await store.version()).toEqual(version);
    });
  });
}

export function buildMetaStoreContract(name: string, create: () => Backend<BuildMetaStore>): void {
  describe(`BuildMetaStore: ${name}`, () => {
    it('reads null when none is stored', async () => {
      expect(await create().open().read()).toBeNull();
    });

    it('reads what another instance wrote last', async () => {
      const backend = create();
      await backend.open().write({ buildId: 'a', timestamp: 1 });
      await backend.open().write({ buildId: 'b', timestamp: 2, builtAt: 1 });

      expect(await backend.open().read()).toEqual({ buildId: 'b', timestamp: 2, builtAt: 1 });
    });

    it('stores a copy, not the object it was given', async () => {
      const store = create().open();
      const meta = { buildId: 'a', timestamp: 1 };
      await store.write(meta);
      meta.buildId = 'changed';

      expect(await store.read()).toEqual({ buildId: 'a', timestamp: 1 });
    });
  });
}

export function useCacheTagStoreContract(name: string, create: () => Backend<UseCacheTagStore>): void {
  describe(`UseCacheTagStore: ${name}`, () => {
    it('loads null when none are stored', async () => {
      expect(await create().open().load()).toBeNull();
    });

    it('loads what was updated', async () => {
      const store = create().open();
      await store.update(new Map([['posts', 10]]));
      expect(await store.load()).toEqual({ posts: 10 });
    });

    it('merges both ways, keeping the later timestamp per tag', async () => {
      const store = create().open();
      await store.update(
        new Map([
          ['posts', 10],
          ['users', 10],
        ])
      );

      const local = new Map([
        ['posts', 5],
        ['users', 20],
        ['pages', 1],
      ]);
      await store.update(local);

      expect(Object.fromEntries(local)).toEqual({ posts: 10, users: 20, pages: 1 });
      expect(await store.load()).toEqual({ posts: 10, users: 20, pages: 1 });
    });

    it('keeps concurrent updates from two instances', async () => {
      const backend = create();
      await Promise.all([
        backend.open().update(new Map([['posts', 1]])),
        backend.open().update(new Map([['users', 2]])),
      ]);
      expect(await backend.open().load()).toEqual({ posts: 1, users: 2 });
    });
  });
}
