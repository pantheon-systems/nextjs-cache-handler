# Changelog

## Unreleased

### Fixed

- On Next.js 16.5, on-demand revalidation of a prerendered route handler that
  uses `'use cache'` no longer returns a 500. Next.js regenerates such a route
  as a prerender and calls the `'use cache'` handler from inside it, and 16.5
  aborts a prerender that reads `Date.now()` as sync IO ("Route /node couldn't
  be rendered statically because it used `Date.now()`"). The GCS and file
  `'use cache'` handlers now read time from `performance.timeOrigin +
  performance.now()`, as Next.js's own default handler does.

## 1.0.0

### Upgrading from 0.x

1.0.0 stops writing the tag-to-keys mapping (`cache/tags/tags.json`). On sites
with many cached pages, that object could grow to tens of megabytes, every 
instance read and rewrote it, and instances could run out of memory. To purge 
the CDN without it, each response now carries its cache tags in `Surrogate-Key`
, and revalidations purge by key.

The package's exports, options and `next.config` setup are unchanged, so you
don't need to change code to upgrade. Then:

1. Expect the first deploy of 1.0.0 to purge the whole CDN cache, once: the
   build it replaces recorded no build key. Later deploys purge only the
   previous build's responses.
2. Preload the tag capture, so the requests that start before Next.js loads
   the cache handler are tagged too. Without it, those responses are sent as
   `private, no-store`, and a response sent before the module loads carries no
   keys, so no purge, not even a deploy's, removes it from the CDN:

   ```bash
   NODE_OPTIONS="--import /path/to/node_modules/@pantheon-systems/nextjs-cache-handler/dist/utils/surrogate-keys.js"
   ```

   Node.js exits at startup if the file is missing. Use the copy of the
   package the cache handler imports: with `output: 'standalone'`, the copy in
   the standalone output, since a deployment may leave out the top-level
   `node_modules`. See [Cache tags as
   Surrogate-Key](README.md#cache-tags-as-surrogate-key).
3. If you call `revalidatePath('/', 'layout')` to clear the whole CDN cache,
   call `clearEdgeCache()` instead. `revalidatePath('/', 'layout')` now purges
   the `_N_T_/layout` key, which Pages Router pages served from the response
   cache and responses whose only keys are the app's own don't carry.
4. A route handler, API route or `getServerSideProps` page that sets its own
   `s-maxage` gets the tags of its URL and route, not the tags of the `fetch()`
   data it read, so `revalidateTag()` of those tags doesn't purge it at the CDN
   (uncahed from 0.x). Add them to its `Surrogate-Key` header, separated by
   spaces.
5. After deploying, read the `[SurrogateKeys] … sent as private, no-store`
   warnings. Each names a path and the reason the CDN was kept from storing
   it: tags not valid as keys, tags over the limits, or no tags captured.
6. On a site that ran out of memory, keep the default `CACHE_PURGE_MODE` 
   (`keys`). `CACHE_PURGE_MODE` `paths` or `both`, and 
   `CACHE_SURROGATE_KEYS=off`, write `tags.json` again.

To go back, set `CACHE_PURGE_MODE=paths` and purge the whole CDN cache once
with `clearEdgeCache()`, since `tags.json` lacks what was cached in keys mode.
Or deploy 0.14.1, whose deploy purges the whole CDN cache.

### Changed: what upgrading changes

Revalidations now purge the CDN by key by default, and the tag-to-keys mapping
(`cache/tags/tags.json`) is no longer written. To keep the earlier behaviour,
set `CACHE_PURGE_MODE=paths` (path purges, `tags.json` written, `Surrogate-Key`
still sent) or `CACHE_SURROGATE_KEYS=off` (no `Surrogate-Key`, and path purges).
With the defaults:

- A response that Next.js served from its response cache with no tags recorded
  for it is sent as `private, no-store`, as are responses whose tags are over
  the `Surrogate-Key` limits or not valid as keys. The
  `[SurrogateKeys] … sent as private, no-store` warning names the path.
- `revalidatePath('/', 'layout')` purges the `_N_T_/layout` key instead of the
  whole CDN. Files under `/_next/static/` stay cached, and so does a response
  whose only keys are the app's own.
- `revalidatePath()` reaches more of the responses that have no Next.js cache
  entry (a route handler, API route or `getServerSideProps` page that sets its
  own `s-maxage`). `revalidatePath('/api/products', 'layout')` purges every such
  response under `/api/products`, where `paths` purged only the URL
  `/api/products`. `revalidatePath()` of a dynamic route, such as
  `revalidatePath('/api/products/[id]', 'layout')`, purges each response an App
  Router route file under it served, where `paths` purged nothing. On Next.js
  16, `revalidatePath()` of a rewrite's destination also purges such a response
  at the URL the visitor requested, where `paths` purged only the destination's
  URL.
- A page served from the cache through a rewrite (`rewrites` in `next.config`,
  or middleware) is now purged at the URL the visitor requested when its
  destination is revalidated, because it carries the destination's tags. `paths`
  purged only the destination's URL.
- Switching back to `paths` or `both` later uses a `tags.json` that lacks what
  was cached in keys mode: purge the whole CDN cache then.
- A deploy purges the previous build's key instead of the whole CDN cache.
  Files under `/_next/static/` carry no build key, so they stay cached across
  deploys: a chunk whose content didn't change keeps its name. The first
  deploy after upgrading still purges the whole CDN cache, because the build
  it replaces recorded no key. `CACHE_DEPLOY_PURGE=full` keeps the whole-cache
  purge.

### Added

- Each CDN-cacheable response carries its Next.js cache tags in a
  `Surrogate-Key` header, so the key purges `revalidateTag()` and
  `revalidatePath()` send match the page at the CDN. On by default;
  `CACHE_SURROGATE_KEYS=off` turns it off. Pages Router pages get
  `_N_T_<pathname>`. See [Cache tags as
  Surrogate-Key](README.md#cache-tags-as-surrogate-key).
- A CDN-cacheable response that Next.js did not serve from its response cache (a
  route handler, API route or `getServerSideProps` page that sets its own
  `s-maxage`) gets the tags Next.js gives an App Router response for its URL
  (`_N_T_/layout`, a layout tag for each path segment, and `_N_T_<pathname>`),
  plus `_N_T_<pathname>/page`, the tags Next.js derives from the App Router
  route file that served it (such as `_N_T_/api/products/[id]/route`), and on
  Next.js 16 the URL tags of a rewrite's destination. `revalidatePath()` of its
  path, of its route, or of a layout above either, then purges it at the CDN. A
  `/_next/data` JSON route gets its page's tags, and `basePath` is left out.
  When Next.js's request data isn't found, a warning is logged once per process
  and the response gets its URL's tags only.
- Each response the CDN can store, and each optimized image it stores
  (`public` with a positive `max-age`), carries the build's key in
  `Surrogate-Key`: `_NCH_BUILD_` and 16 hex characters of a SHA-256 of the
  build ID and deployment ID. The key is recorded with the build in
  `build-meta.json` (and the `'use cache'` handler's `_build-meta.json`), and
  the next deploy purges it. Files under `/_next/static/` don't carry it. A
  response with no tags still goes out as `private, no-store` in keys mode: the
  build's key alone doesn't let a revalidation reach it. In `paths` and `both`
  modes such a response carries the build's key alone. No key is added when
  the build ID can't be read, or with `CACHE_SURROGATE_KEYS=off`, and the next
  deploy then purges the whole CDN cache.
- `CACHE_DEPLOY_PURGE`: `key` (default) purges the previous build's key on a
  deploy, when that build recorded one, and the whole CDN cache otherwise.
  `full` always purges the whole CDN cache. Another value logs a warning and
  uses `key`. A refused key purge is sent again as a full purge is: by the
  purge queue ahead of other purges, then by the deploy's background clean-up,
  which records the key on `route-cache-cleanup.json`.
- `CACHE_SURROGATE_KEYS_MAX` sets the most keys in one header (default `380`,
  minimum `1`, maximum `385`), the build's key included. The header is also
  limited to 8,000 bytes, because Cloud Run drops a longer header line and the
  CDN then stores the page without keys.
- `CACHE_PURGE_MODE` chooses what a revalidation purges at the CDN: `keys`
  (default), `paths` or `both`, case ignored.
  - `paths` purges the affected pages' URLs and each tag as a key, as before. 
  - With `keys`, `revalidateTag()` and `revalidatePath()` purge each tag as a
    key alone, without reading the tag-to-keys mapping, and
    `revalidatePath('/', 'layout')` purges the `_N_T_/layout` key instead of the
    whole CDN.
  - When a process reads another process's revalidation, `keys` purges each
    revalidated tag it sent in a `Surrogate-Key` since then, and no paths;
    `both` adds those key purges to the path purges. Each process remembers the
    keys it sent within about 4 MB of memory.
  - ISR regeneration of an App Router page purges its `_N_T_<path>` key in
    `keys` mode instead of its path, and both in `both` mode; Pages Router pages
    are purged by path in every mode.
  - Unset, or any other value, gives `keys`, or `paths` with
    `CACHE_SURROGATE_KEYS=off`. `keys` set with `CACHE_SURROGATE_KEYS=off` uses
    `both`.
- `CACHE_PURGE_MODE=keys` sends a response with a positive `s-maxage` as
  `private, no-store` when its tags can't all go out as keys, or Next.js served
  it from its response cache with no tags recorded and it has no `Surrogate-Key`
  or `Cache-Tag` of its own.
  - A `Surrogate-Key` or `Cache-Tag` the app sets keeps a response cacheable on
    any route; `Cache-Tag`'s tags are added to `Surrogate-Key`. Files under
    `/_next/static/` and optimized images are left as they are.
- `CACHE_STALE_NO_CDN=on` sends a response Next.js marks `x-nextjs-cache: STALE`
  as `public, max-age=0, must-revalidate`, except optimized images. Off by
  default.
- `dist/utils/surrogate-keys.js` can be preloaded with `NODE_OPTIONS=--import`,
  so requests that start before Next.js loads the cache handler are tagged too.
- With `CACHE_PURGE_MODE=keys`, the handler no longer writes the tag-to-keys
  mapping (`cache/tags/tags.json`), the single object whose writes GCS throttled
  with 429s on sites running many instances. Caching a page or `fetch()` result
  no longer queues a write, and a deploy's background clean-up no longer removes
  earlier builds' route keys from it. An existing mapping is left in place.
  Switching back to `paths` or `both` uses it again, but it lacks what was
  cached in keys mode: purge the whole CDN cache then, and see [How the mapping
  is written to GCS](README.md#how-the-mapping-is-written-to-gcs) for `fetch()`
  entries.
- With `CACHE_PURGE_MODE=keys`, a deploy prunes `revalidations.json` by age
  instead of deleting the fetch entries listed under old revalidations' tags in
  the tag-to-keys mapping: it removes the revalidations older than
  `CACHE_REVALIDATIONS_MAX_AGE_DAYS` (default `31`) and older than the previous
  build. The value must be more than the age at which the cache bucket deletes
  objects (30 days on Pantheon), so no fetch entry predates a pruned
  revalidation. See [How long revalidations are
  kept](README.md#how-long-revalidations-are-kept).

#### Logs

*New warnings:*

- `[SurrogateKeys] <path>: Surrogate-Key truncated to <n> keys (limit <max> keys
  or 8000 bytes)`, `[SurrogateKeys] <path>: <n> tags not valid as Surrogate-Key
  keys were left out` and `[SurrogateKeys] <path>: sent as private, no-store
  (<reason>), so the CDN keeps no copy it can't purge by key`, each as a JSON
  line with `"severity": "WARNING"`, at most once per path per minute and 100
  times a minute in all. The metrics line counts every one.
- `[PurgeMode] CACHE_DEPLOY_PURGE="<value>" is not one of key, full; using
  key`, once per value per server process.
- `[PurgeMode] CACHE_PURGE_MODE="<value>" is not one of paths, both, keys; using
  keys` (`using paths` with `CACHE_SURROGATE_KEYS=off`), once per value per
  server process.
- `[PurgeMode] CACHE_PURGE_MODE=keys needs Surrogate-Key capture, which
  CACHE_SURROGATE_KEYS=off turns off: no cached response would carry its tags
  for a key purge to match; using both`, once per server process.
- `Could not set Surrogate-Key:`, `Could not mark the response no-store:`,
  `Could not check a response before its headers:`,
  `Could not check the responses in flight:`, `Could not record response tags:`
  and `Could not record the tags of <key>:`
- `[SharedRevalidations] CACHE_REVALIDATIONS_MAX_AGE_DAYS="<value>" is not a
  positive number of days; using 31` and `[SharedRevalidations]
  CACHE_REVALIDATIONS_MAX_AGE_DAYS=<days> is not more than the cache bucket's
  30-day lifecycle: …`, once per value per server process, when the first cache
  handler is constructed.

*Added:*

- `Purging the previous build's responses at the CDN by their key <key>`, or
  `Purging the whole CDN cache: <reason>`, once per deploy as a warning, after
  `New build detected`.
- One JSON line every 60 s per server process,
  `nextjs-cache-handler surrogate-key metrics`, with `responsesWithKeys`,
  `keysPerResponse`, `truncations`, `pathKeysAdded`, `noStoreOverrides` and
  `staleKeptOutOfCdn`. Not logged when all are zero.
- `<path>: Surrogate-Key with <n> keys` and
  `<path>: stale response kept out of the CDN` (debug).

*Changed:*

- The metrics line's `responsesWithKeys` and `keysPerResponse` count
  optimized images and responses that carry only the build's key, and the
  build's key in each response.
- The `'use cache'` handler's `Edge cache purge on build invalidation failed:`
  is now `Edge cache purge of the previous build's key <key> on build
  invalidation failed:` or `Edge cache purge of the whole CDN cache on build
  invalidation failed:`.
- `[SharedRevalidations] Pruned <n> revalidation(s) older than the previous
  build` is now `Pruned <n> revalidation(s) older than <ISO time>`.
- In keys mode, the route cache clean-up's warnings say
  `tags map left as it is (keys mode)` where they said `tags map pruned`, and
  `leaving the tags map as it is (keys mode)` where they said
  `pruning the tags map`.

### Internal refactor

- The shared revalidations (`cache/tags/revalidations.json`), the recorded build
  (`build-meta.json`, `use-cache/_build-meta.json`) and the `use cache` tag
  timestamps (`use-cache/_tags.json`) are read and written through store
  interfaces in `src/stores/`, with a GCS implementation and an in-memory one.
  The GCS object names, their contents and the requests made for each operation
  are unchanged. `GcsCacheHandler` takes the stores as an optional second
  constructor argument, and `UseCacheGcsHandler` as `stores` in its options;
  Next.js passes neither, so the GCS stores are used.
- Both handlers now read build metadata the same way. A stored `build-meta.json`
  of `null` is read as a different build, as the `use cache` handler already
  read it, where the route handler read it as no build recorded. Any stored
  value that is not a JSON object logs `Stored build metadata is not a JSON
  object; treating it as a different build`, which replaces `Stored build
  metadata is not valid JSON; treating it as a different build`.

## 0.14.1

### Fixed

- A `revalidateTag()` for a tag on thousands of pages no longer leaves the
  server unable to answer requests. The handler sent one CDN purge request per
  page, all started together: on a site where one tag covered about 40,000
  cached URLs, the process logged `connect EMFILE` during each revalidation and
  stopped answering, and visitors got 502s until it finished. Purge requests now
  go through a queue, one per server process and purge target (a bundled copy of
  this package has its own).
- Build-time prerenders are served again when the image normalizes file mtimes,
  as Cloud Native Buildpacks do (every mtime is 1980-01-01). Next.js takes a
  build prerender's age from its mtime, so from 16.4 it treated each one as past
  its `expire` and re-rendered it on the first request to each instance
  (`x-nextjs-cache: REVALIDATED`), discarding build-time values such as
  `'use cache'` results. A build prerender whose mtime is before 2000 is now
  dated to when its build was first recorded, or to the process start when no
  build is recorded.
- Node middleware runs again with `experimental.turbopackModuleFragments` on.
  Next.js 16.4 bundles `config.cacheHandler` into Node middleware, and the GCS
  handler imported `@google-cloud/storage` at module top level, so the library
  was evaluated in the middleware bundle, where Turbopack's module fragments
  threw `ReferenceError: Cannot access '<x>' before initialization` on every
  request. The library is now loaded with `import()` the first time a GCS bucket
  is needed, which also keeps it out of every middleware bundle's static graph.
- Revalidations recorded against an older build are pruned again when a new
  build deploys on images that normalize file mtimes (Cloud Native Buildpacks
  set every mtime to 1980-01-01). The build time kept in `build-meta.json`
  (`builtAt`) was taken from the prerenders' mtimes, so it was 1980 and no
  revalidation was ever older than it. When the mtimes are normalized, `builtAt`
  is now the time the build was first recorded, the same time its build
  prerenders are dated to (see above). A deploy from a build that already
  recorded a 1980 `builtAt` (0.14.0 or earlier) prunes nothing, as before;
  builds recorded by this version prune normally.

### Added

- `CACHE_PURGE_CONCURRENCY` sets how many CDN purge requests are in flight at
  once per server process (default `10`, clamped to `1`–`200`).
- `CACHE_PURGE_MAX_PATHS` sets the most path purges outstanding (default `200`):
  the paths one purge adds plus those still waiting to be sent. Paths that are
  already waiting are not counted again. A purge that would take the total over
  it sends the tags as keys and one full purge instead. This clears the site's
  whole CDN cache, so a site whose tags cover most of its pages now gets a full
  purge on most revalidations. It applies to every path purge, including
  `clearEdgeCachePaths()`.
- `CacheClearResult.fullPurge` is `true` when a path purge was replaced by a
  full purge.

### Changed

- A path, key or full purge that is already waiting to be sent is not sent
  twice; one already in flight is sent once more after it, however often it is
  requested meanwhile. A full purge that has not started covers the path purges
  waiting with it, and is sent ahead of the key purges waiting with it.
- After a 429 or 5xx from the purge service the handler pauses purges for the
  response's `Retry-After`, or 1 s doubling, at most 30 s. A refused path or key
  purge is not retried; a refused full purge is sent again after the pause, up
  to three times in all. Purges waiting or requested during the pause are sent
  after it, one at a time until the service answers normally. When the pauses of
  refusals in a row add up to two minutes (the eighth refusal with the default
  doubling) the purges still waiting are given up on and logged.
- A purge request's timeout (5 s for a path or key, 10 s for a full purge) now
  runs from when the request starts, not from when it was asked for, so a
  request that waits its turn is not timed out early.
- `revalidateTag()` and `revalidatePath()` wait at most 10 s for their first
  purge, a new build waits at most 10 s for its full purge before serving, and
  `flushSharedTagsMapping()` waits for the purges it sends until its deadline. A
  purge that takes longer is still sent. When a pause after a refusal has 10 s
  or more left, `revalidateTag()` and `revalidatePath()` do not wait at all. A
  new build whose full purge is refused starts serving after that first answer,
  as before; the purge is now sent again in the background. The background
  clean-up after a new build waits at most 10 s for its full purge, as before,
  and tries again on its next run if there was no answer. Before, the longest
  wait was one request's timeout (5 s for paths and keys, 10 s for a full
  purge); a purge that has to wait its turn could otherwise take longer than
  that.
- `CacheClearResult.paths` lists cleared paths and keys in the order they were
  given, not the order the requests finished.
- Debug lines that list purged paths show the first ten and a count of the rest.

#### Logs

*New warnings:*

- `One purge added <n> paths[, with <n> path purges already waiting], over
  CACHE_PURGE_MAX_PATHS (<max>): purging the whole edge cache instead`
- `Purge service answered HTTP <status>: pausing edge purges for <n> ms (<n>
  waiting, sent after the pause, one at a time until the service answers
  normally)`
- `Purge service answered HTTP <status>: pausing edge purges for <n> ms`, alone,
  when the refusals reach the two minutes with nothing waiting
- `Purge service answered HTTP <status>: pausing edge purges for <n> ms. It has
  refused <n> requests in a row through <n> s of pauses: gave up on <n> edge
  purges that were waiting. The CDN keeps those entries until they expire or are
  purged again`
- `<n> delayed CDN purge(s) had no answer by the shutdown deadline; any not yet
  sent are lost if the process exits now`
- `Failed to clear the whole edge cache: HTTP <status>` and
  `Error clearing the whole edge cache:`. A failed full purge was not logged
  when its caller did not read the result.

*Added:*

- `Build prerender <key> has a normalized mtime (<time>); dating it <time>`
  (debug).

*Changed:*

- `Failed to clear path <path>: HTTP <status>`, `Error clearing path <path>:`
  and the same for keys are logged once per request sent, not once per caller
  that shared it.
## 0.14.0

### Added

- `CACHE_GCS_API_ENDPOINT` points the GCS handlers at a GCS emulator, for tests.
  It is ignored on Cloud Run.

### Changed

- With the GCS handler, a new build no longer makes requests wait for the
  earlier builds' route entries to be deleted: a background clean-up deletes
  them. The file handler still deletes `route-cache/` before it serves.
- Only one instance at a time deletes the earlier builds' route entries.
- Earlier builds' route keys are removed from `cache/tags/tags.json` by the
  background clean-up, after the delete, and only for keys whose entries are not
  the running build's. With `CACHE_BUILD_INVALIDATION=off` the clean-up does not
  delete anything and still prunes the tags map, as 0.13.4 did.

#### Logs

*Renamed:*

- `Route cache invalidation: deleted …` is now
  `Route cache clean-up for build <id> finished: …`.
- `Route cache invalidation stopped: …` and `Route cache invalidation failed. …`
  are now `Route cache clean-up for build <id> stopped …`.
- `Removed <n> route keys of the previous build from …` is now
  `Removed <n> route keys of earlier builds from …`.
- `Tags mapping write recovered after …` is now
  `Tags mapping flush recovered after …`.
- `Error reading tags mapping during revalidateTag:` is now `Error reading tags
  mapping; only build prerender keys are known for these tags:`.
- `Could not read build prerender tags:` is now
  `Could not read build prerender tags or build time:`.
- In the `use cache` handlers, `SET <key>: empty tags array (known Next.js bug)`
  is now `SET <key>: no tags (none declared, or not passed on by Next.js)`,
  logged at debug instead of warn.


*New warnings:*
- `Route cache clean-up for build <id> started`, `… resumed, …`
- the progress line `… deleted <n> objects of earlier builds so far …` (at most
  every 5 minutes)
- `Route cache clean-up lock held by <owner> expired; took it over`
- `CDN purge for build <id>, which failed when the build was recorded, has now
  been sent`.

*Errors worth alerting on:*

- `Could not record the route cache clean-up in …`: the clean-up does not run
  for this deploy; the earlier builds' entries stay in storage until the next
  deploy.
- `CDN purge for build <id> failed again (5 background attempts); giving up.`:
  pages from the previous build stay in the CDN until they expire or the edge
  cache is cleared.
- `Route cache clean-up for build <id> stopped …`,
  `Route cache clean-up for build <id> finished: …` and
  `Could not take the route cache clean-up job …`, which are errors only for 401
  and 403: the service account lacks permission on the bucket, so every run
  stops the same way.
- `CACHE_GCS_API_ENDPOINT is ignored on Cloud Run …`: the setting is for tests
  and should be removed from the service.

#### Dependencies

- `@google-cloud/storage` ^7.21.0 → ^8.4.0: It brings `google-auth-library` 11,
  `gaxios` 7, `teeny-request` 11 and `node-fetch` 3. `@google-cloud/storage`,
  `google-auth-library` and `teeny-request` require Node.js ≥ 22.
  - Under many concurrent downloads, storage 8 can log a
    `MaxListenersExceededWarning` from `teeny-request`. See
    [googleapis/google-cloud-node#9185](https://github.com/googleapis/google-cloud-node/issues/9185)
    for more info.

### Fixed

- The delete on a new build no longer removes pages that instances of the new
  build cached during the deploy. It skips objects stamped with the running
  build, and each delete is conditional on the object not having changed since
  it was listed.
- Removing earlier builds' keys from `cache/tags/tags.json` no longer drops for
  good the keys of pages the new build cached during the prune; they are added
  back once a second listing finds those pages, so revalidating their tags
  purges them from the CDN again.
  - Note: Until then, which with a large route cache can take minutes,
    revalidating their tags purges the tags but not those pages' paths.
  - The removals are saved in `route-cache-cleanup-removals.json` until the keys
    are added back, so a clean-up that stops part-way, or loses its lock to
    another instance, no longer loses those keys.
- A full CDN purge that fails when a new build is recorded is retried in the
  background up to 5 times, about 1, 2, 4, 8 and 16 minutes after the failure.
- Deletes that still fail with 429 (throttling) after a retry now log the
  suggestion to lower `CACHE_INVALIDATION_DELETE_CONCURRENCY`; before, only
  server and network errors did.

## 0.13.4

### Added

- `CACHE_INVALIDATION_DELETE_CONCURRENCY` sets how many deletes are in flight at
  once when a new build deletes `route-cache/` and when `clearSharedCache()`
  runs (default `50`, clamped to `1`–`200`).
- `CACHE_BUILD_INVALIDATION=off` stops a new build from deleting `route-cache/`,
  for when the delete itself is the problem; the build is still recorded and the
  CDN still purged. Entries from earlier builds are still not served (see
  below).
- `getSharedCacheStats({ limit })` reads at most `limit` entries per cache type
  (fetch, route, image) instead of every object.
- `getSharedCacheCounts()` returns the number of objects in each cache, route
  objects by the build that wrote them, the size of the tag-to-keys mapping and
  the recorded build, without reading any entry (on GCS, one list request per
  1,000 objects plus two small reads). Use it to watch a large cache grow, or to
  see how many objects an earlier build left behind. Route entries now also
  carry their build as GCS object metadata (`generation`), which listings
  return.

### Fixed

- A new build no longer runs instances out of memory when `route-cache/` is
  large. The handler listed every object under `route-cache/` into memory, then
  sent one delete request per object at once; on a site with about 69,000
  objects, instances ran out of memory before the delete finished, and since
  `build-meta.json` is written after it, every restart saw the new build again
  and started over. Objects are now listed 1,000 at a time and deleted with at
  most `CACHE_INVALIDATION_DELETE_CONCURRENCY` in flight, so memory stays flat
  however many there are. A process that stops part-way keeps what it deleted,
  and the next one deletes only what is left.
- The route-cache delete on a new build is logged as a warning with its counts
  and duration
  (`Route cache invalidation: deleted <deleted>/<listed> objects in <ms>ms`),
  and so is the new build itself. Failures used to be swallowed without a log.
- Route entries from another build are no longer served. Each route entry now
  records the build that wrote it, and one from a different build is a cache
  miss. Entries a failed delete left behind, or that the other revision wrote
  during a rollout or rollback, could serve HTML that loads another build's
  scripts. Fetch and image entries are unchanged.
- Transient GCS failures (throttling, timeouts, server and network errors) are
  retried: page listings twice with backoff, deletes once. What still fails is
  logged with counts by status code, the first error, and the fix: delete
  permission on the bucket for 401/403 (logged as an error), or a lower
  `CACHE_INVALIDATION_DELETE_CONCURRENCY` for throttling.
- A failed delete no longer skips the full CDN purge on a new build. One failure
  used to skip it, leaving the previous build's pages in the CDN.
- A process whose build ID can't be read (`fallback-<timestamp>`, when neither
  `.next/BUILD_ID` nor the build manifest is readable from the working
  directory) skips the build check with a warning. Every such cold start used to
  delete `route-cache/` and purge the whole CDN. Such a process can't tell
  builds apart, so a deploy no longer deletes or purges anything for it, and it
  serves route entries from any build; the warning says to start the server from
  the directory that contains `.next`.
- A new build removes the previous build's route keys from
  `cache/tags/tags.json`. Nothing removed them before, so the file grew with
  every URL ever cached, and each tag revalidation purged the CDN for pages that
  no longer exist. Fetch keys stay, since fetch entries survive deploys. An
  instance whose check finishes after another instance has already recorded the
  new build leaves the file alone, since the new build's pages use the same keys
  and may already be in it.
- `clearSharedCache()` and `getSharedCacheStats()` list and delete or download a
  page at a time with a bounded number of requests in flight, instead of
  everything at once.

## 0.13.3

### Added

- CI runs the unit and integration tests against the newest Next.js 15 and 16
  releases on every pull request.

### Fixed

- The package works on Next.js 15 (15.5.28 and later). 0.13.2 imported Next.js
  16-only modules and failed to load on 15, although its peer dependency allowed
  `next@>=14.0.0`. The peer dependency is now `next@>=15.5.28 <17.0.0`.
- The `use cache` handlers accept Next.js 15's calls: `getExpiration(...tags)`
  with the tags spread as arguments, and `expireTags(...tags)`, which
  invalidates like `updateTags()`. `expireTags` is optional on the
  `UseCacheHandler` type, so existing implementations still compile.
- Tag revalidations are recorded in the format the running Next.js reads:
  `{ stale, expired }` on 16, a single timestamp on 15. Writing the 16 format on
  15 would make `revalidateTag()` invisible to Next's own tag checks. On Next.js
  15 every revalidation is immediate; it has no stale-but-served state.
- During `next build`, `use cache` entries use Next's in-memory default handler
  through `cache-handlers/default.external.js`, which exists on 15 and 16,
  instead of `createDefaultCacheHandler`, which is 16-only.
- Cache keys that differ only in characters outside `[a-zA-Z0-9-]` (`/docs/a/b`
  and `/docs/a_b` under one catch-all route) no longer share a GCS object or
  file, which let one page be served another's entry. Their names now end in `_`
  and a hash of the full key. Keys longer than 200 characters are also cut to
  fit, so the file handlers cache a long slug or `use cache` key instead of
  failing every write with `ENAMETOOLONG`. Fetch and image entries keep their
  names; route and `use cache` entries are stored under new names, so they miss
  once and are rendered again.
- A failed read of `build-meta.json` or `use-cache/_build-meta.json` is no
  longer taken as a first run, which recorded the new build without wiping
  `route-cache/` or purging the CDN. The build check is retried on the next
  request instead, and metadata that isn't valid JSON counts as a different
  build.
- On Next.js 15, a soft revalidation made by a Next.js 16 instance sharing the
  bucket is applied. It keeps the tag's earlier `expired`, which a 15 instance
  used instead of the new `stale`.
- On Next.js 15, a cached `fetch` or `unstable_cache` entry is no longer served
  after `revalidateTag()` or `revalidatePath()` revalidated one of its tags, or
  one of the requesting route's implicit tags. Next.js 15 leaves that check to
  its own FileSystemCache, which a custom handler replaces, so these entries
  kept being served until their `revalidate` time ran out and they regenerated
  in the background. Next.js 16 already checked them.
- `FileCacheHandler.get()` and `set()` wait for the build check, as the GCS
  handler's do. A request on a cold start could read a route entry left from the
  previous build before it was wiped.
- On Next.js 15, a tag revalidation older than the one already recorded (one
  that reached this instance late) no longer replaces it, which made entries the
  newer revalidation expired look fresh again.
- On Next.js 15, a revalidation time ahead of the instance's clock (written by
  an instance whose clock runs ahead) is recorded as now. Next.js 15 treats
  every entry older than the tag's timestamp as expired, even if that timestamp
  is still ahead, so entries regenerated before the clock caught up expired at
  once and were rendered again on every read.
- An instance now purges the CDN for pages it served from cache after another
  instance revalidated them, once it reads that revalidation from
  `revalidations.json`. Until then it could put the old page back in the CDN.
  Only paths this process served after the revalidation are purged, so an
  instance that served none sends no purge, and `revalidatePath('/', 'layout')`
  does not purge the whole site again from each instance. The purge starts in
  the request whose cache read found the revalidation, but that read does not
  wait for it. Revalidations already stored when an instance first reads the
  object are not purged.
- The GCS `use cache` handler keeps entries a process has read or written in
  memory (new optional `memoryMb` option on `createUseCacheHandler` or
  `CACHE_USE_CACHE_MEMORY_MB`, default `32`, `0` disables), with the same tag
  and revalidate checks as a GCS read. With `cacheComponents` and
  `experimental.cachedNavigations`, Next ends a render's static stage without
  waiting for cache reads, so a hit that needed a GCS round trip arrived too
  late for the client to reuse the segment, and the navigation waited for the
  server. A memory hit arrives in time. A key's first read on a new process
  still goes to GCS.
- The GCS `use cache` handler's `refreshTags()` no longer waits for GCS. Next
  awaits it before a request's first `'use cache'` read, so the round trip
  pushed even memory hits past the static stage. Tag timestamps now reload in
  the background, at most once per `CACHE_TAGS_REFRESH_INTERVAL_MS`, so another
  instance's revalidation reaches this instance's `'use cache'` reads within
  about one interval. This instance's own `updateTag()`/`revalidateTag()`
  applies at once, as do revalidations the route cache handler has read from
  `revalidations.json`, so a regenerated page never stores an older
  `'use cache'` value as fresh. Cached navigations need both this change and the
  in-memory entries.
- `clearEdgeCachePaths()` purges the trailing-slash URL on sites with
  `trailingSlash: true` (`/about/`, not `/about`). It used to drop the slash, so
  it missed the URL the CDN caches. Without `trailingSlash` it still drops it.
- Regenerating a Pages Router page under `/index` (such as `pages/index/foo.js`)
  purges the data route Next serves,
  `/_next/data/<buildId>/index/index/foo.json`, not
  `/_next/data/<buildId>/index/foo.json`.
- Regenerating a Pages Router page in a default locale also purges its URL
  without the locale prefix (`/blog` as well as `/en/blog`), which is where Next
  serves it. Default locales come from `i18n.defaultLocale` and each
  `i18n.domains` entry.
- A page whose dynamic segment contains `/`, `?`, `#` or `\` (`/what%3F`) is
  purged at its decoded URL (`/what?`), which is what the CDN keys it by. The
  purge used the cache key as Next escapes it, so it never matched.
- `clearEdgeCachePaths()` drops a query string or fragment from the paths you
  pass (`/search?q=x` purges `/search`). The CDN keys a page by its path alone,
  so a purge that kept the query matched nothing.

## 0.13.2

### Fixed

- A slow read of revalidations from other instances no longer delays every cache
  read by up to 2 s. Each read used to start its own 2 s wait, so when GCS was
  slow to answer, every cache read made during that time took up to 2 s longer.
  Reads now share one deadline, 2 s after the in-flight read started, so a read
  arriving during a stall waits only for the time left, and one arriving after
  it goes ahead at once.
- The "Revalidations from other instances took over 2000ms to read" warning is
  logged once per streak of slow reads instead of once per waiting cache read,
  which could produce dozens of lines for a single stall. The recovery message
  reports how many slow reads there were and how many cache reads were served
  without them. Both are now logged as `[SharedRevalidations]` instead of
  `[GcsCacheHandler]`.
- `use cache` entries set during `next build` are served again within the same
  build process. 0.13.1 made the `use cache` handlers miss every read during the
  build, but Next's prerender reads back what it just cached, so cached data
  counted as uncached: static output rendered runtime values
  (`use-cache-metadata-route-handler` sitemaps showed `runtime` instead of
  `buildtime`, and so did `fallback-shells` layouts), and builds with Cache
  Components could fail with "encountered uncached or runtime data during
  prerendering" (`resume-data-cache`). During the build the handlers now use
  Next's own in-memory default handler, per process. Build-time values still
  never reach GCS, the shared file store, or a runtime read, and the build still
  never reads or deletes the live revision's entries.
- A server action that calls `revalidateTag()` or `revalidatePath()` responds
  after the first CDN purge again, not after the second. 0.13.1 waited for the
  second purge (two refresh intervals, 2 s by default) before responding, so the
  action's response took 2 s or more and clients saw the page update late (the
  Next.js `app-action`, `parallel-routes-revalidation` and
  `actions-revalidate-remount` deploy tests timed out). The second purge still
  waits until every instance has applied the revalidation, now on a timer:
  second purges due within 1 s of each other go out as one, each path and key
  once, and `flushSharedTagsMapping()` sends any still owed at shutdown.
- `clearEdgeCachePaths()` and the handlers' path purges send each path once per
  call. Repeats, and `a` alongside `/a` (the same request), used to send one
  request each. `/a/` is still its own path, since with `trailingSlash` it is
  the URL the CDN caches.

## 0.13.1

### Fixed

- `use cache` results computed during `next build` are no longer served at
  runtime. Next calls the `use cache` handlers while it prerenders, including
  for routes it then treats as dynamic, and the GCS (and shared file) store kept
  those entries under the runtime's generation ID, so a dynamic page could
  render a build-time value (`app-dir/use-cache-private` showed `buildtime`
  instead of `runtime`). During the build phase the `use cache` handlers now
  neither persist nor read entries. Build-time values still reach the runtime
  through Next's prerender output.
- The GCS `use cache` handler no longer runs its build-invalidation check during
  `next build`. The build used to record the new generation in
  `_build-meta.json` and purge the CDN before the new revision was serving, so
  the runtime saw a matching generation and never purged. The runtime that
  serves the build now does both, as the route handler already did.
- A build no longer deletes `use cache` entries that the live revision is still
  serving (a build-phase read used to delete any entry with a different
  generation).
- CDN path purges target the page's URL on Next.js 16.3.8+, which keys route
  cache entries as `/route-cache/<kind>/<hash>/$<path>`. The GCS handler purged
  that key as if it were a path, so neither ISR regeneration (including Pages
  Router `res.revalidate()`) nor `revalidateTag()`/`revalidatePath()` cleared
  the CDN.
- The root page's cache key (`/index`) now purges `/`, not `/index`.
- `revalidateTag()` and `revalidatePath()` now purge pages prerendered at build.
  Those pages are served from the build output and never pass through `set()`,
  so the tag mapping had no keys for them until they regenerated (never, for a
  fully static page). Each process now indexes their tags from
  `prerender-manifest.json` and the `.meta` files, with no writes to shared
  storage.
- `revalidatePath()` purges its own path even when no cache key is recorded for
  it, using the `_N_T_` tag (including the `/page` and `/layout` type forms).
  `revalidatePath('/', 'layout')` purges the whole site.
- Tag (key) purges are sent even when no cache keys are found. They clear
  nothing today, but match once responses carry tags as `Surrogate-Key`.
- Partial-fallback shell keys (such as `/prefix/c/[two]`) are no longer purged
  as paths, as they match no URL. The `_`-prefixed key handling is removed:
  route keys always start with `/`.
- A revalidation made on one instance now applies on every instance. Next.js
  records revalidations in a per-process manifest, so an instance that did not
  receive the `revalidateTag()` kept serving the old page, and the CDN cached it
  again after the purge. Revalidations are now stored in
  `cache/tags/revalidations.json` and applied by each instance before it serves
  from the cache.
- A page cached on one instance shortly before its tag is revalidated on another
  is now purged. The revalidating instance read a tags mapping that did not have
  the key yet; the instance that flushes the key now purges it when one of its
  tags was revalidated after it was cached.
- Regenerating a Pages Router page also purges its `/_next/data/<buildId>/…json`
  data route, which client-side navigations fetch and the CDN caches.
- CDN purges use the served URL on sites with `trailingSlash: true` (`/tags/`,
  not `/tags`) or a `basePath`.
- `clearSharedCache()` keeps the cached entries of fully static routes again on
  Next.js 16.3.8+, whose route keys no longer matched the static-route list.
- Every handler instance finds the build output. Next.js 16.3.8 constructs some
  instances without `serverDistDir` (seen with the handler bundled through
  `transpilePackages`); those now read `.next/server` under the working
  directory, so `revalidateTag()` on them also purges build-time prerenders.

### Changed

- New optional `CACHE_TAGS_REFRESH_INTERVAL_MS` (default `1000`, minimum `100`):
  how often each process reads revalidations made by other processes.
- `revalidateTag()` stores the revalidation in GCS before reading the tags
  mapping (batching revalidations that arrive within 250 ms into one write, and
  retrying a failed write for up to 5 s), purges the CDN, then purges it again
  once every instance has applied the revalidation (two refresh intervals, 2 s
  by default). A server action that revalidates responds that much later. A
  revalidation that could not be stored is retried on later cache reads and at
  `flushSharedTagsMapping()`, and its second purge runs once it is stored.
- A cache read waits at most 2 s for revalidations from other instances before
  serving with what the instance already knows.
- At each deploy, the first instance of the new build prunes
  `revalidations.json` to the revalidations made since the previous build,
  deleting first the `fetch`/`unstable_cache` entries listed under the pruned
  tags (the only entries that survive a deploy and can be older).
  `build-meta.json` gains `builtAt`, so pruning starts at the second deploy
  after upgrading.

## 0.13.0

### Fixed

- GCS tag-mapping writes (`cache/tags/tags.json`) no longer exceed GCS's
  one-write-per-second-per-object limit under load. Next.js constructs a cache
  handler per request, so the write buffer was per request rather than per
  process, and concurrent buffers overwrote each other's tag entries. The GCS
  handler now shares one buffer per process, writes with an `ifGenerationMatch`
  precondition (re-reading and re-applying on conflict), skips writes that would
  not change the mapping, no longer writes on `revalidateTag()` (pending updates
  are overlaid on the read instead), and retries failed writes with capped
  exponential backoff instead of every two seconds forever. Failures log one
  warning per streak instead of one error per attempt.
- A failed read of the tag mapping no longer wipes it. Any transport or parse
  error used to be treated as an empty map, and the pending updates were written
  over the real one. Transport errors now fail the flush and the updates stay
  queued. An unparseable map is replaced under a generation precondition, with a
  warning.
- Storage clients are shared per process and split by purpose: one for
  unconditional cache-entry and build-meta writes, one for the conditional
  tag-map and tag-timestamp writes. The client library disables retries on its
  shared state for unconditional uploads, so sharing one client could strip
  retries from the conditional writes. The tags client does not retry 429s
  itself. The handler's paced backoff handles rate limits.
- The build-invalidation check on a cold start now runs once per process even
  when several handlers are constructed concurrently (the check is memoized as a
  promise instead of a flag set after an await).
- `UseCacheGcsHandler.updateTags()` serializes concurrent writes of
  `use-cache/_tags.json`, merges with the stored timestamps under a generation
  precondition instead of overwriting them, and backs off after a failure.
- A redeploy that changes the Next.js deployment ID (`deploymentId` in
  `next.config`, or `NEXT_DEPLOYMENT_ID`) now invalidates the route/ISR cache
  and the `use cache` entries, and purges the CDN. Next writes a constant
  `BUILD_ID` whenever a deployment ID is set, so the build-ID comparison never
  saw a new build. Build-scoped invalidation is now keyed on the build ID plus
  the deployment ID (`<BUILD_ID>:<deploymentId>`), read from
  `NEXT_DEPLOYMENT_ID` or `.next/routes-manifest.json`. Matches Vercel, whose
  ISR cache is scoped per deployment.

  **Upgrade behaviour:** sites with no deployment ID are unaffected (the key is
  exactly the old `BUILD_ID`, so no invalidation on upgrade). Sites with a
  deployment ID invalidate once on the first startup after upgrading.

### Changed

- New optional `CACHE_TAGS_FLUSH_INTERVAL_MS` (default `5000`, minimum `1000`)
  controls how often each process writes the tag mapping. The previous fixed
  interval was `1000`.
- The tag mapping and tag timestamps are no longer pretty-printed, and the tag
  mapping is no longer created on handler start (the first flush creates it with
  `ifGenerationMatch: 0`). This also removes the `exists()` call every request
  made on the mapping before its first cache operation.
- All small JSON writes (cache entries, build meta, tag mapping, tag timestamps)
  use `resumable: false`, one HTTP round trip instead of two.
- New `flushSharedTagsMapping({ timeoutMs? })` export writes pending tag-mapping
  updates immediately, retrying a failed write until the deadline (default 8000
  ms) because several instances shutting down together take turns on the shared
  object, and returns how many buffers were fully flushed. For apps that handle
  `SIGTERM` themselves via `NEXT_MANUAL_SIG_HANDLE`. Call it from process-level
  code (a custom server), not from code Next.js bundles.
- The tag-mapping flush interval carries upward-only random jitter of up to 25%
  (`TagsBuffer` option `intervalJitter`), so processes that start together do
  not keep writing the shared object in the same second.
- Pending tag updates are dropped only after they have been pending for more
  than 10 minutes of failed writes (`TagsBuffer` option `maxPendingAgeMs`), not
  after a fixed number of attempts.
- `GcsCacheHandler.writeTagsMapping()` (protected, unused since updates go
  through the buffer) now throws instead of performing an unsafe whole-map
  write.
- `TagsBuffer`'s `readTagsMapping`/`writeTagsMapping` callbacks now carry the
  object generation (`{ mapping, generation }` / `(mapping, generation)`). Only
  relevant if you construct `TagsBuffer` directly.

### Added

- `getCacheGenerationId()` exported from the utils. `getBuildId()` is unchanged
  and still returns the plain `BUILD_ID`.

## 0.12.0

### Changed

- Bumped the `next` devDependency to `^16.3.6` (and the example app to
  `next@~16.3.6` with `react`/`react-dom@^19.3.0`) to test and confirm
  compatibility with Next.js 16.3.

### Fixed

- `get` now returns `null` for a page, route handler or Pages Router entry that
  carries an expired tag, as Next.js's built-in `FileSystemCache.get` does.
  Entries whose tags are only stale are still returned, so
  `revalidateTag(tag, 'max')` keeps serving the last-good value while it
  regenerates. Before this, an immediate invalidation
  (`revalidateTag(tag, { expire: 0 })`, `updateTag` or `revalidatePath`) served
  stale content once on Next.js 16.2, and on 16.3 re-ran every cached scope on
  each affected route instead of only the tagged ones.

## 0.9.0

### Changed

- `revalidateTag` no longer deletes the underlying cache entries it revalidates.
  This matches Next.js's own built-in `FileSystemCache.revalidateTag`, which
  never deletes entries either — staleness is tracked via the shared
  `tagsManifest` instead, so the last-good value stays servable while Next
  revalidates in the background (and so `cacheComponents`/PPR routes can resume
  from the cached postponed state).

  **If you relied on the previous behavior** (cache entries being physically
  deleted on `revalidateTag`), this is a behavior change: entries now remain
  readable until overwritten by a subsequent `set`.

- `revalidateTag` now accepts an optional second `durations` argument
  (`{ expire?: number }`), matching Next's `CacheHandler.revalidateTag`
  signature. Passing `{ expire: N }` sets a future expiry (soft/background
  revalidation) instead of the immediate hard expiry used when no durations are
  provided.

### Fixed

- Fixed a race condition in the build-prerender fallback lazy-init
  (`getBuildPrerender`) where concurrent first-miss callers could read a
  not-yet-assigned instance field as a false miss. Now memoized as an in-flight
  promise.
