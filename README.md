# @pantheon-systems/nextjs-cache-handler

Next.js cache handlers for Pantheon. In production they store the cache in a
Google Cloud Storage (GCS) bucket shared by every instance of the site and purge
Pantheon's CDN when content is revalidated. Without a bucket (local
development) they store the cache in files under `.next/cache`.

## Supported versions

- Next.js 15.5.28 or later 15.x, and 16.x
- Node.js 22 or later

[![Next.js 15](https://github.com/pantheon-systems/nextjs-cache-handler/actions/workflows/next-15.yml/badge.svg?branch=main&event=push)](https://github.com/pantheon-systems/nextjs-cache-handler/actions/workflows/next-15.yml?query=branch%3Amain)
[![Next.js 16](https://github.com/pantheon-systems/nextjs-cache-handler/actions/workflows/next-16.yml/badge.svg?branch=main&event=push)](https://github.com/pantheon-systems/nextjs-cache-handler/actions/workflows/next-16.yml?query=branch%3Amain)

Each badge shows whether the tests on `main` pass against the newest Next.js 15
or 16 release.

## Setup

```bash
npm install @pantheon-systems/nextjs-cache-handler
```

Name the handler files `.mjs`, as below: Next.js imports them at run time and
does not compile them.

### Pages, route handlers, `fetch` and ISR (`cacheHandler`)

```javascript
// cache-handler.mjs
import { createCacheHandler } from '@pantheon-systems/nextjs-cache-handler';

// 'auto' uses GCS when CACHE_BUCKET is set, and files otherwise.
export default createCacheHandler({ type: 'auto' });
```

```javascript
// next.config.mjs
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default {
  cacheHandler: path.resolve(__dirname, './cache-handler.mjs'),
  cacheMaxMemorySize: 0, // turn off Next.js's in-memory cache
};
```

### `'use cache'` (Next.js 16, `cacheHandlers`)

Next.js calls `get()`, `set()` and the other methods on the module's default
export and does not instantiate it, so export an instance:

```javascript
// use-cache-handler.mjs
import { createUseCacheHandler } from '@pantheon-systems/nextjs-cache-handler/use-cache';

const UseCacheHandler = createUseCacheHandler({
  type: 'auto',
  memoryMb: 32, // GCS only: memory per process for recent entries (0 turns it off)
});

export default new UseCacheHandler();
```

```javascript
// next.config.mjs (imports and __dirname as above)
export default {
  cacheHandler: path.resolve(__dirname, './cache-handler.mjs'),
  cacheHandlers: {
    default: path.resolve(__dirname, './use-cache-handler.mjs'),
  },
  cacheMaxMemorySize: 0,
  cacheComponents: true,
};
```

### Edge routes and edge middleware

The GCS and file handlers run only in Node.js. A cache handler configured in
`next.config` is also bundled into edge routes and edge middleware, so the
package has a second entry point for the edge runtime, with the same functions
backed by handlers that do nothing (every read misses, every write is dropped).
Next.js picks it through the `edge-light`, `worker`, `workerd` and `browser`
[export conditions](https://nodejs.org/api/packages.html#conditional-exports).
Edge code never writes to the shared cache.

> **Do not add this package to `transpilePackages`.** Next.js then bundles its
> source for the edge runtime without the export conditions, and the edge build
> fails on `fs` or `net`.

## How the CDN is purged

On Pantheon (when `OUTBOUND_PROXY_ENDPOINT` is set, which the platform does)
the handlers purge the CDN:

| Event | Default purge (`CACHE_PURGE_MODE=keys`) |
|---|---|
| `revalidateTag(tag)` | the key `tag` |
| `revalidatePath(path)` | the keys Next.js revalidates for the path, such as `_N_T_/blog` |
| `revalidatePath('/', 'layout')` | the key `_N_T_/layout`, which every App Router page carries |
| ISR regeneration of an App Router page | the page's `_N_T_<path>` key |
| ISR regeneration of a Pages Router page | the page's URL and its `/_next/data/…json` URL |
| A deploy | the previous build's key, once the new build starts; see [Deploys](#deploys) |

A revalidation is purged twice: at once, and again about 2 seconds later
(`CACHE_TAGS_REFRESH_INTERVAL_MS` plus up to 1 second), once every instance
has read it, so an instance that had not read it yet cannot put the old page
back in the CDN. An instance that reads another instance's revalidation also
purges the keys it sent since then.

A server action that revalidates responds after the first purge, waiting at
most about 15 seconds (storing the revalidation, then the purge). A route
handler responds first, and Next.js finishes the revalidation afterwards. A
failed purge never fails the cache operation.

### Cache tags as `Surrogate-Key`

A key purge removes the CDN copies stored with that key. So each response the
CDN can store (a positive `s-maxage`, and none of `private`, `no-store`,
`no-cache`) carries, in a `Surrogate-Key` header, the tags of the cache entries
it was built from:

- **Tags are sent as Next.js produced them**, sorted, without duplicates.
- **Pages Router pages** get `_N_T_<pathname>`, on the page and on its
  `/_next/data` JSON, so `revalidatePath(pathname)` reaches them but
  `revalidatePath('/', 'layout')` does not.
- **Responses that did not come from Next.js's response cache** (a route
  handler, API route or `getServerSideProps` page that sets its own
  `s-maxage`) have no cache entry. They get the tags `revalidatePath()` sends
  for their URL and for each layout above it (`_N_T_/layout`, a layout tag for
  each path segment, `_N_T_<pathname>` and `_N_T_<pathname>/page`), the tags of the App Router
  route file that served them (such as `_N_T_/api/products/[id]/route`), and on
  Next.js 16 the URL tags of a rewrite's destination. For
  `/api/products/7` served by `app/api/products/[id]/route.ts`,
  `revalidatePath('/api/products/7')`, `revalidatePath('/api/products',
  'layout')` and `revalidatePath('/api/products/[id]', 'layout')` all purge
  it. `revalidateTag()` of a tag the response read with `fetch()` does not:
  set that tag in the response's own `Surrogate-Key` header.
- **A `Surrogate-Key` or `Cache-Tag` header the app sets is kept**, and the
  tags are added to it. A purge matches keys exactly, case included.
- **Tags that can't be keys are left out:** empty, longer than 256 characters,
  or containing anything but printable ASCII without spaces and commas.
- **The build's key** (`_NCH_BUILD_` and 16 hex characters, a hash of the
  build ID and deployment ID), which the next deploy purges. Optimized images
  the CDN stores (`public` with a positive `max-age`) carry only this key.
  Files under `/_next/static/` carry none: their names change with their
  content.
- **At most `CACHE_SURROGATE_KEYS_MAX` keys (default 380), the build's key
  included, and 8,000 bytes.** Cloud Run drops a response header line over
  8,192 bytes; the CDN would then store the page with no keys, and no purge
  would remove it before it expires.

With the default `keys` mode, a response with a positive `s-maxage` is sent as
`private, no-store` instead, so the CDN keeps no copy a key purge can't reach,
when:

- Next.js served it from its response cache, no tags were recorded for it, and
  the app set no `Surrogate-Key` or `Cache-Tag`;
- a tag or key is not valid, or the keys are over either limit;
- the header could not be set;
- the request started before Next.js loaded the cache handler (the first
  requests after a cold start), and the app set no valid `Surrogate-Key` or
  `Cache-Tag`.

Files under `/_next/static/` and optimized images (`/_next/image`) are never
sent as `private, no-store`. Each response sent as `private, no-store` logs a warning naming the
path (at most once per path per minute). To close the cold-start gap, load the
capture module before Next.js:

```bash
NODE_OPTIONS="--import /path/to/node_modules/@pantheon-systems/nextjs-cache-handler/dist/utils/surrogate-keys.js"
```

Node.js exits at startup if an `--import` file is missing, so check the path
against the deploy, and set it only where the server starts (not for the 
install or the build, which run before the file exists). Preload the copy of 
the package that the cache handler imports. With `output: 'standalone'`, that 
is the copy in the standalone output, since a deployment may leave out the 
top-level `node_modules`. A preloaded copy and the cache handler's copy share 
one capture, so they must be the same version.

The capture loads with any import of this package, not only the cache handler.
If the app's cache handler is an earlier version (one Pantheon supplies, for 
example), importing this version anywhere in the app loads its capture, which 
finds no tags recorded and, in `keys` mode, sends every CDN-cacheable response 
from Next.js's response cache as `private, no-store`.

### Purge modes

`CACHE_PURGE_MODE` chooses what a revalidation purges:

- **`keys`** (default): each revalidated tag as a key, and nothing else, as
  described above.
- **`paths`**: each tag as a key, plus the URL of every page the tag affects,
  found in a tag-to-pages map the handler keeps in the bucket
  (`cache/tags/tags.json`). `revalidatePath('/', 'layout')` purges the whole CDN
  cache. Responses are never sent as `private, no-store`. This is the default
  when `CACHE_SURROGATE_KEYS=off`.
- **`both`**: the purges of `paths`, plus the key purges `keys` sends for ISR
  regeneration and for another instance's revalidation.

In `paths` and `both` mode a revalidation can purge thousands of URLs, so the
purges are limited per server process:

- at most `CACHE_PURGE_CONCURRENCY` (default 10) requests in flight;
- more than `CACHE_PURGE_MAX_PATHS` (default 200) URLs waiting becomes one
  purge of the whole CDN cache, which logs `purging the whole edge cache
  instead`;
- after a 429 or 5xx from the purge service the handler pauses (the
  `Retry-After`, or 1 second doubling, at most 30 seconds). A refused URL or key
  purge is not sent again; a refused whole-cache purge is sent up to 3 times.
  After two minutes of pauses in a row, the purges still waiting are dropped
  with a warning.

In `paths` and `both` mode a page cached by one instance reaches the map in
the bucket up to `CACHE_TAGS_FLUSH_INTERVAL_MS` later, because the map is one
object that GCS lets all instances write about once per second. A process that
stops with updates still queued loses them, and later revalidations of those
tags then do not purge those URLs (see
[`flushSharedTagsMapping()`](#flushsharedtagsmappingoptions)).

`keys` mode does not write the map. When you switch from `keys` back to `paths`
or `both`, the map lacks every page cached while `keys` was on: purge the
whole CDN cache then (`clearEdgeCache()`).

### Batching revalidations

Revalidations are shared between instances through one GCS object, which
accepts about one write per second. Next.js passes every `revalidateTag()` and
`revalidatePath()` made in one request to the handler together, and
revalidations that reach a process within 250ms share a write. A CMS that sends
one webhook per changed item, many per second, makes instances wait their turn
on that object. Send the changed items in one request instead:

```ts
// app/api/revalidate/route.ts
import { revalidateTag } from 'next/cache';

export async function POST(request: Request) {
  // Verify the webhook's signature or shared secret first.
  const { tags } = (await request.json()) as { tags: string[] };
  for (const tag of tags) {
    revalidateTag(tag, 'max');
  }
  return Response.json({ revalidated: tags.length });
}
```

## Deploys

When a new build starts serving, its first request waits for one purge (at
most 10 seconds) of the previous build's key, which every response of that
build the CDN could store carries. The rest of the CDN cache stays. The handler
purges the whole CDN cache instead when:

- the previous build recorded no key: the first deploy after upgrading from a
  version without build keys, or a build that ran with
  `CACHE_SURROGATE_KEYS=off`;
- `CACHE_DEPLOY_PURGE=full` is set.

A response sent before the capture module loaded (see [Cache tags as
`Surrogate-Key`](#cache-tags-as-surrogate-key)) carries no build key, so a
deploy's key purge does not remove it; preloading the module closes that gap.
A refused purge is sent again, first by the purge queue and then by the
background clean-up, as the same purge. Then:

- page and route handler entries of earlier builds are no longer served, and
  are deleted from the bucket in the background, a page of 1,000 objects at a
  time;
- `fetch()`, `unstable_cache` and optimized image entries are kept;
- `'use cache'` entries of earlier builds are deleted when they are read.

The handler tells builds apart by `.next/BUILD_ID` and, when one is set, the
deployment ID, so start the server from the directory that contains `.next`.
If the build ID can't be read, the handler logs a warning and can't detect
deploys, and the `'use cache'` handler purges the whole CDN cache each time a
process starts. Responses then carry no build key.

The background delete needs delete permission on the bucket. It logs a warning
when it finishes (`Route cache clean-up for build … finished`), and an error
naming the permission when deletes are refused. `CACHE_BUILD_INVALIDATION=off`
turns the delete off: earlier builds' entries are still not served, but they
stay in the bucket.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `CACHE_BUCKET` | – | GCS bucket for the cache. Set on Pantheon. Without it, `type: 'auto'` uses files. |
| `OUTBOUND_PROXY_ENDPOINT` | – | Pantheon's purge API. Set on Pantheon. Without it, the CDN is not purged. |
| `CACHE_DEBUG` | off | `true` or `1` logs each cache read, write, hit and miss. |
| `CACHE_PURGE_MODE` | `keys` | `keys`, `paths` or `both`; see [Purge modes](#purge-modes). Another value logs a warning and uses the default. `keys` with `CACHE_SURROGATE_KEYS=off` logs a warning and uses `both`. |
| `CACHE_SURROGATE_KEYS` | on | `off` stops adding the `Surrogate-Key` header and makes `paths` the default mode. |
| `CACHE_SURROGATE_KEYS_MAX` | `380` | Most keys in one `Surrogate-Key` header, the build's key included, from `1` to `385`. |
| `CACHE_DEPLOY_PURGE` | `key` | `full` makes a deploy purge the whole CDN cache instead of the previous build's key; see [Deploys](#deploys). Another value logs a warning and uses `key`. |
| `CACHE_STALE_NO_CDN` | off | `on` sends a response Next.js marks `x-nextjs-cache: STALE` as `public, max-age=0, must-revalidate`, so the CDN never stores a page known to be stale. Raises origin load for stale-while-revalidate pages. |
| `CACHE_PURGE_CONCURRENCY` | `10` | Purge requests in flight per process, `1` to `200`. |
| `CACHE_PURGE_MAX_PATHS` | `200` | URL purges waiting per process before one whole-cache purge replaces them. |
| `CACHE_TAGS_REFRESH_INTERVAL_MS` | `1000` | How often each process reads other instances' revalidations, at least `100`. Cache reads wait up to 2 seconds for it. Also sets the delay of the second purge. |
| `CACHE_TAGS_FLUSH_INTERVAL_MS` | `5000` | How often each process writes the tag-to-pages map, at least `1000` (`paths` and `both` modes). Raise it if a site with many instances logs `429` warnings. |
| `CACHE_USE_CACHE_MEMORY_MB` | `32` | Memory per process for recent `'use cache'` entries (GCS). `0` turns it off. The `memoryMb` option takes precedence. |
| `CACHE_INVALIDATION_DELETE_CONCURRENCY` | `50` | Deletes in flight during a deploy's clean-up and `clearSharedCache()`, `1` to `200`. Lower it if deletes are throttled. |
| `CACHE_BUILD_INVALIDATION` | on | `off` stops a deploy from deleting earlier builds' page entries; see [Deploys](#deploys). |
| `CACHE_REVALIDATIONS_MAX_AGE_DAYS` | `31` | `keys` mode: days a revalidation is kept. Must be more than the bucket's object lifetime (30 days on Pantheon), or a `fetch()` entry cached before a revalidation can be served again after it; `30` or less logs a warning. |
| `CACHE_GCS_API_ENDPOINT` | – | Testing only: URL of a GCS emulator such as [fake-gcs-server](https://github.com/fsouza/fake-gcs-server). Requests go without credentials. Ignored on Cloud Run. |

## API reference

All functions are exported from `@pantheon-systems/nextjs-cache-handler`, and
pick GCS when `CACHE_BUCKET` is set and files otherwise.

### `createCacheHandler(config?)`

Returns the handler class for `cacheHandler`. `config.type` is `'auto'`
(default), `'gcs'` or `'file'`.

### `createUseCacheHandler(config?)`

Returns the handler class for `cacheHandlers`; export an instance (see
[Setup](#use-cache-nextjs-16-cachehandlers)). Takes `type`, and `memoryMb` for
the GCS handler. Also exported from
`@pantheon-systems/nextjs-cache-handler/use-cache`.

### `getSharedCacheStats(options?)`

Reads every entry and returns its key, type and tags. On a large cache, pass
`{ limit }` to read at most that many entries per type (fetch, route, image).

```typescript
const stats = await getSharedCacheStats({ limit: 100 });
// { size, keys: ['fetch:abc123', …], entries: [{ key, tags, type, lastModified }, …] }
```

Route keys are shown by their storage name, not their URL.

### `getSharedCacheCounts()`

Counts the objects of each type without reading them (on GCS, one list request
per 1,000 objects), and reads the size of the tag-to-pages map and the recorded
build. Route objects are also counted by the build that wrote them: any build
other than `buildMeta.buildId` is left over and not served. Rejects when the
cache can't be read.

```typescript
const counts = await getSharedCacheCounts();
// {
//   route: { objects: 1912, byGeneration: { 'a1B2c3:dpl-9': 1890, unstamped: 22 } },
//   fetch: { objects: 340 },
//   image: { objects: 57 },
//   tagsMap: { bytes: 48211 },        // null when there is none
//   buildMeta: { buildId: 'a1B2c3:dpl-9', timestamp: 1791201540000, builtAt: 1791201480000 }
// }
```

Each call lists the whole cache. If you expose it through a route, require
authentication.

### `getUseCacheStats()`

Returns the `'use cache'` entries, like `getSharedCacheStats()`.

### `clearSharedCache()`

Deletes every fetch, image and page entry except pages that never revalidate
(SSG), and the tag-to-pages map, then purges the whole CDN cache if it deleted
anything. Returns the number of entries deleted. It leaves `'use cache'`
entries and stored revalidations.

### `clearEdgeCachePaths(paths)` and `clearEdgeCache()`

Purge the given URLs, or the whole CDN cache for the site. Each path gets the
trailing slash the site serves it with, and loses any query string or
fragment. Pass `basePath` as part of the path. For a Pages Router page, also
pass its `/_next/data/<buildId>/<page>.json` URL. Both return `null` without
`OUTBOUND_PROXY_ENDPOINT`.

### `flushSharedTagsMapping(options?)`

Next.js exits on `SIGTERM` before the handler can finish its queued work: the
second purges of recent revalidations, revalidations not yet stored, and in
`paths` and `both` mode the tag-to-pages map updates. If your app sets
`NEXT_MANUAL_SIG_HANDLE` and handles the signal itself, call this before
exiting. It retries until `options.timeoutMs` (default 8000, inside Cloud Run's
10-second shutdown grace period).

Call it from process-level code such as a custom `server.js`. Code Next.js
bundles (route handlers, `instrumentation.ts`) can get its own copy of the
package, whose call does nothing. It returns the number of map buffers it
flushed, so in `paths` or `both` mode a `0` where updates were expected means it
ran in the wrong copy. In `keys` mode it always returns `0`.

### Handler classes

`GcsCacheHandler`, `FileCacheHandler`, `UseCacheGcsHandler` and
`UseCacheFileHandler` are exported for use without the factories. The edge
entry point does not export them.

## Logging

`warn` and `error` are always logged. `debug` and `info` (each read, write,
hit, miss and purge) are logged only with `CACHE_DEBUG=true` or `1`:

```
[GcsCacheHandler] GET: /api/posts
[GcsCacheHandler] HIT: /api/posts (route)
[GcsCacheHandler] SET: /api/users (fetch)
[EdgeCacheClear] Cleared 3/3 paths in 45ms
```

Every 60 seconds each process logs one JSON line,
`nextjs-cache-handler surrogate-key metrics`, with counts since the last line:
`responsesWithKeys`, `keysPerResponse`, `truncations`, `pathKeysAdded`,
`noStoreOverrides` and `staleKeptOutOfCdn`. It is not logged when every count
is zero.

## Further reading

[ARCHITECTURE.md](ARCHITECTURE.md) describes what is stored where, every purge
the handler sends, how deploys are detected, and the known gaps.

## License

MIT
