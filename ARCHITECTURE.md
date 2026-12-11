# How the cache is stored and invalidated (Next.js origin and CDN)

Scope: the GCS handlers (`src/handlers/gcs.ts`,
`src/handlers/use-cache/gcs.ts`), the edge purge client
(`src/edge/edge-cache-clear.ts`) and the Surrogate-Key capture
(`src/utils/surrogate-keys.ts`). The file handlers are not covered.

---

## 1. The pieces and where state lives

```mermaid
flowchart LR
  visitor([Visitor]) --> cdn[(CDN edge cache)]
  cdn -- "miss" --> inst1["Cloud Run instance A<br/>Next.js + GcsCacheHandler"]
  cdn -- "miss" --> inst2["Cloud Run instance B<br/>Next.js + GcsCacheHandler"]

  subgraph proc["Per process (in memory)"]
    manifest["Next tagsManifest<br/>(stale / expired per tag)"]
    buffer["TagsBuffer<br/>pending tag → key adds<br/>(none in keys mode)"]
    delayed["DelayedPurges<br/>second purges on a timer"]
    tagts["use cache tag timestamps<br/>(reloaded in the background)"]
    served["servedAt<br/>route path → last time served from cache"]
    ucmem["use cache memory entries<br/>LRU, CACHE_USE_CACHE_MEMORY_MB"]
    recent["Surrogate-Key recent keys<br/>path → keys, up to 4 MB (section 5)"]
    sent["Surrogate-Key sent keys (both, keys modes)<br/>key → last time sent, up to 4 MB (section 3)"]
  end
  inst1 -.-> proc

  subgraph gcs["GCS bucket (prefix: '' for live or when PANTHEON_ENVIRONMENT is unset, environments/ENV/ otherwise)"]
    route["route-cache/KEY.json<br/>pages, route handlers<br/>stamped with their generation"]
    fetchc["fetch-cache/KEY.json<br/>fetch, unstable_cache"]
    image["image-cache/KEY.json"]
    tags["cache/tags/tags.json<br/>tag → cache keys<br/>(not written in keys mode)"]
    reval["cache/tags/revalidations.json<br/>tag → stale/expired/at"]
    meta["build-meta.json<br/>generation = BUILD_ID[:deploymentId]"]
    uc["use-cache/KEY.json"]
    ucTags["use-cache/_tags.json<br/>tag → timestamp"]
    ucMeta["use-cache/_build-meta.json"]
  end
  inst1 --> gcs
  inst2 --> gcs

  build[".next (build output)<br/>server/: prerendered .html/.body/.meta<br/>prerender-manifest.json"]
  inst1 -. "read-through on miss" .-> build

  inst1 -- "DELETE purges" --> proxy["Purge API<br/>OUTBOUND_PROXY_ENDPOINT"]
  proxy --> cdn
```

- Next's `tagsManifest` holds `{ stale, expired }` per tag on Next.js 16 and a
  single revalidation timestamp on Next.js 15, which has no stale-but-served
  state: every revalidation expires the tag at once.
  `src/utils/tags-manifest.ts` reads and writes whichever format the running
  Next.js uses; `revalidations.json` keeps the 16 shape on both, and an instance
  on 15 applies an entry by the later of its `stale` and `expired` times that
  has passed, or by `stale` when neither has (a soft revalidation from 16 keeps
  the tag's earlier `expired`). A time still ahead of this instance's clock is
  recorded as now: Next.js 15 expires every entry older than the timestamp, with
  no check that it has passed. A time older than the one recorded leaves the
  recorded one in place, so entries it expired stay expired.
- `get()` returns a miss for an entry carrying a tag that expired after the
  entry was written (on Next.js 16 a soft `revalidateTag(tag, profile)` only
  marks it stale, and the entry is served while it regenerates). For pages,
  route handlers and Pages Router entries the tags come from the entry. For
  `fetch` and `unstable_cache` entries on Next.js 15 they are the fetch's tags
  plus the requesting route's implicit tags, from `ctx`. Next.js 16 checks fetch
  entries itself, but Next.js 15 leaves that to the FileSystemCache this handler
  replaces.
- `servedAt` holds the public paths this process served from GCS entries, up to
  5000 (the oldest are dropped first). It is filled only in `paths` and `both`
  modes and when `OUTBOUND_PROXY_ENDPOINT` is set, and never for images or
  build-prerender hits. Its only use is deciding which pages to purge when this
  process learns of another instance's revalidation (section 3).
- The `use cache` handler keeps entries it recently read or wrote in memory
  (LRU, 32 MB by default). A memory hit skips the GCS round trip but goes
  through the same tag and revalidate expiry checks.
- Build-time prerendered pages are not in GCS. They are served from
  `.next/server` when GCS misses (`getBuildPrerender` in `base.ts`), and their
  tags are indexed per process from the build output (`loadBuildPrerenderTags`),
  never written to `tags.json`.
- The CDN caches whatever `Cache-Control` Next sends (for a static page,
  `s-maxage=31536000`). The handler changes that header only in keys mode (the
  default), which sends a response its keys can't cover as `private, no-store`,
  and with `CACHE_STALE_NO_CDN=on` (section 5). Before its `s-maxage` runs out,
  only a purge makes the CDN drop an entry. Removing or expiring a GCS entry
  does not remove the CDN copy made from it. Unless `CACHE_SURROGATE_KEYS=off`,
  the copy carries the entry's tags as keys, so a revalidation's key purge
  removes it; with the switch off, only a path or full purge removes it.
- `KEY` in an object name is the cache key itself when it has only
  `[a-zA-Z0-9-]` (fetch keys, and image keys without `_`) and at most 200
  characters. Any other key is sanitized to those characters, cut to fit, and
  suffixed with `_` and a hash of the full key (`src/utils/object-names.ts`), so
  keys that sanitize or cut alike still get their own objects. 200 keeps file
  names under the 255-byte limit most file systems set.

## 2. Serving and storing a page

```mermaid
sequenceDiagram
  autonumber
  participant V as Visitor
  participant CDN
  participant B as Instance (Next + handler)
  participant G as GCS
  participant FS as .next/server

  V->>CDN: GET /blog/x
  alt CDN hit
    CDN-->>V: cached page
  else CDN miss
    CDN->>B: GET /blog/x
    B->>B: ensureInitialized() (build check once per process, see 6)
    B->>G: once a second, read revalidations.json's metadata, and download it only if its generation changed (wait ≤ 2 s, shared deadline)
    B->>B: apply revalidations to tagsManifest
    B->>G: read route-cache/KEY.json
    alt GCS hit, tags not expired
      G-->>B: entry (served even if stale, while it regenerates, Next.js 16 only)
      B->>B: onServed: remember the path in servedAt (paths and both modes)
    else GCS hit with a tag that expired after it was written
      B->>B: miss, without reading the build prerender
    else GCS miss
      B->>FS: build prerender read-through
      FS-->>B: prerendered page, or nothing
    end
    opt nothing usable: render
      B->>B: render page
      B->>G: write route-cache/KEY.json (set)
      opt paths or both mode
      B->>B: TagsBuffer.addTags(key, tags)
      Note over B,G: tags.json is flushed about every 5 s (CACHE_TAGS_FLUSH_INTERVAL_MS plus up to 25% jitter, backing off up to 60 s after failures): by an unref'd timer, or inline by the next set() with tags once due. Each flush is a conditional write, re-read and retried up to 3 times on a conflict, so it merges with other instances' writes.
      end
      B->>CDN: ISR purge, in the background: an App Router entry's _N_T_<path> key (keys and both modes), and the page's path (paths and both modes, and keys mode when the entry lacks that tag). A Pages entry by path, plus its /_next/data route and, under a default locale, its unprefixed URL
    end
    B-->>CDN: page + Cache-Control, and Surrogate-Key with the tags of the entries read or written (unless CACHE_SURROGATE_KEYS=off, section 5)
    CDN-->>V: page (now cached at the CDN)
  end
```

## 3. `revalidateTag()` / `revalidatePath()` and the two CDN purges

Called from a server action, a route handler (for example a site's
`/api/revalidate`), or Next's `revalidatePath` (which revalidates the implicit
`_N_T_<path>` tags).

```mermaid
sequenceDiagram
  autonumber
  participant Caller as Server action / route handler
  participant A as Instance A (revalidating)
  participant G as GCS
  participant B as Instance B (not refreshed yet)
  participant P as Purge API (OUTBOUND_PROXY_ENDPOINT)
  participant CDN

  Caller->>A: revalidateTag('posts')
  A->>A: tagsManifest: posts stale (or expired, always expired on Next.js 15)
  A->>G: write revalidations.json (batched 250 ms, retried ≤ 5 s)
  A->>G: read tags.json, overlay this process's unflushed keys
  A->>A: + build-prerender keys for the tag, + implicit _N_T_ paths
  A->>A: keys → public paths (basePath, trailingSlash, delimiter escapes decoded)
  A->>P: FIRST PURGE: DELETE /keys/TAG per tag + DELETE /paths/PATH per path, through the purge queue (for revalidatePath('/', 'layout'), or for more paths than CACHE_PURGE_MAX_PATHS: the key DELETEs plus one full purge instead of the paths)
  P->>CDN: purge
  A-->>Caller: server action: response after the revalidations.json store (up to about 5 s), the tags.json read and the first purge (up to 10 s), not the second purge. Route handler: Next 16 responds first and finishes the revalidation afterwards

  Note over B,CDN: Race window: B re-reads revalidations.json at most once per second
  CDN->>B: miss for /blog/x
  B-->>CDN: OLD page (B still thinks it is fresh) → CDN caches it again

  B->>G: re-read revalidations.json (at its next cache read, at most once a second)
  B->>B: posts stale (expired on Next.js 15) → next read of /blog/x regenerates (after a soft revalidation it serves the old page once more, which the CDN can store unless CACHE_STALE_NO_CDN=on)

  Note over B,CDN: Instance B's own purge: when B reads the revalidation, it purges the paths it served after it
  B->>P: PURGE paths in servedAt newer than the revalidation (started inside the request that read it, not awaited)
  P->>CDN: purge (drops the old copy B put back)

  Note over A: DelayedPurges: due one refresh interval + up to 1 s after the first purge (2 s by default). The timer fires 1 s after the earliest due one and sends every purge due by then, so purges due close together go as one
  A->>P: SECOND PURGE (backstop): same keys and paths, merged with other second purges in the window
  P->>CDN: purge
```

**Keys mode (`CACHE_PURGE_MODE=keys`).** The first and second purge are the key
`DELETE`s alone, one per tag (`revalidationPurge` in `gcs.ts`). `revalidateTag`
does not read `tags.json` or the build prerenders' tags (`needsAffectedKeys`),
and builds no paths: each response the CDN stores carries its tags as
`Surrogate-Key` (section 5), so a tag's key reaches every page it affects,
whichever instance cached it. `revalidatePath` arrives as `_N_T_<path>` tags and
is purged as those keys; `revalidatePath('/', 'layout')` purges `_N_T_/layout`,
which every App Router page carries, instead of the whole site. Keys mode does
not write `tags.json` (section 2), so there is no flush and no flush purge
(`purgeMissedRevalidations`): the revalidation purged its tags as keys, which
reach the page whatever `tags.json` held, and purges them again once every
instance has applied it. The ISR purge of an App Router entry is its
`_N_T_<path>` key (section 4).

When an instance learns of a revalidation made elsewhere
(`SharedRevalidations.setOnLearned` → `purgeServedAfterRevalidation`), it purges
only the paths it served from its cache since that revalidation, allowing 1s of
clock skew. An instance that served none of them does not send a purge, and a
`revalidatePath('/', 'layout')` does not make every instance purge the whole
site.

In keys mode it purges by key instead: each revalidated tag it sent in a
cacheable response's `Surrogate-Key` since that tag's revalidation
(`lastSentWithKey`), and no paths. It does not read `tags.json` or record
`servedAt`. `setSurrogateKey` records each key it sends (`rememberSentKeys` in
`surrogate-keys.ts`) in `both` and `keys` modes, so pages served from the build
prerenders are covered too. The record is limited to 4 MB of heap per process,
counted as each key's length plus 80 bytes, and the least
recently sent keys are forgotten first; a key forgotten before the instance
learns of the revalidation is not purged. In `both` mode the instance sends
these key purges as well as its path purges.

Unlike the second purge, this one needs no timer. It usually starts inside the
request whose cache read refreshed `revalidations.json`, so it has CPU, and the
cache read does not wait for it to finish. It can also start from this
instance's own `revalidations.json` write, or from a `tags.json` flush (inline
in a `set()`, on the buffer's timer, or in `flushSharedTagsMapping()`).
Revalidations that were already stored when an instance's first read of the
object finishes are skipped. That read usually completes before the instance
serves anything, but not always: `get()` stops waiting after `REFRESH_WAIT_MS`
(2s) and serves with what it has, and the read keeps going. Pages served while
it was in flight are skipped too. Pages served from the build prerenders in
`.next/server` are never in `servedAt`, so this purge misses them as well.
Section 7 lists both gaps.

What each step depends on:

| Step | Code | If it fails or is late |
|---|---|---|
| Store revalidation | `shared-revalidations.ts`, `revalidateTag` in `base.ts` | Retried on later reads and at `flushSharedTagsMapping()`; the second purge waits for the store (`whenStored` in `onRevalidateComplete`, `gcs.ts`). Other instances keep serving the old page until the store succeeds. |
| Read tags map | `readTagsMapping` in `gcs.ts` | Logged; the tags, the implicit `_N_T_` paths, this process's own keys and build prerenders are still purged, but keys only other instances flushed are missed. Not read in keys mode. |
| First purge | `purgeNow` in `gcs.ts`, `clearPaths` and `clearKeys` in `edge-cache-clear.ts` | One request per path up to `CACHE_PURGE_MAX_PATHS`, one full purge above it; in keys mode, one request per tag and no paths. A path or key purge is not retried; a full purge is sent up to 3 times. The revalidation waits for it at most 10s, and what is still queued then is sent when the instance next has CPU. A server action's response waits for that; a route handler's does not. |
| Purge by an instance that learned of it | `shared-revalidations.ts` (`notifyLearned`), `purgeServedAfterRevalidation` in `gcs.ts` | Logged, never rejects; one request per path, no retry. Skipped for revalidations found on the instance's first read, and its path purges never cover build-prerender hits. In keys and both modes, also one request per tag it sent since, build-prerender hits included. |
| Second purge | `onRevalidateComplete` in `gcs.ts`, `delayed-purges.ts` | On a timer: with request-based CPU it fires at the instance's next request; lost if the process stops first, unless the app calls `flushSharedTagsMapping()` (needs `NEXT_MANUAL_SIG_HANDLE`). |

Pages Router entries carry no tags (Next writes `x-next-cache-tags` only for App
Router pages and route handlers), so no tag in `tags.json` finds them and these
path purges include no data routes or unprefixed locale URLs. A Pages Router
page is purged when it regenerates, by its ISR purge (section 4). With
`CACHE_SURROGATE_KEYS=on`, responses built from a Pages Router entry, its data
route included, carry `_N_T_<path>` for the entry's path, so a key purge of that
tag removes them at the CDN (section 5).

`use cache` entries are invalidated separately: Next calls the `use cache`
handler's `updateTags` (Next.js 16) or `expireTags` (Next.js 15; the handler's
`expireTags` calls `updateTags`), which writes `use-cache/_tags.json` timestamps
(`updateTags` in `use-cache/gcs.ts`). It ignores `durations`, so a soft
`revalidateTag(tag, profile)` expires `use cache` entries at once. That handler
sends no CDN purges for tags; the route handler's purge above covers the pages.

Other instances' `use cache` reads see the invalidation two ways:

- `refreshTags()` reloads `_tags.json` in the background, at most once per
  `CACHE_TAGS_REFRESH_INTERVAL_MS`, and returns without waiting for GCS. Next
  awaits it inside a staged render whose static stage ends after one task.
  Waiting on GCS there would push every cached result out of the static stage,
  and the client could no longer reuse them.
- `invalidatedAt(tag)` also checks Next's `tagsManifest`, which the route
  handler fills from `revalidations.json`. It reads it through
  `src/utils/tags-manifest.ts`, so Next.js 15's timestamp entries count too. A
  render can't reuse a value older than a revalidation the process already knows
  of, even before the background reload finishes.

## 4. Everything that sends a CDN purge

```mermaid
flowchart TB
  subgraph triggers["Triggers"]
    t1["revalidateTag / revalidatePath<br/>onRevalidateComplete, gcs.ts"]
    t2["ISR regeneration stores a route<br/>onRouteCacheSet, gcs.ts"]
    t3["tags.json flush finds keys whose tag<br/>was revalidated before they were written to tags.json<br/>purgeMissedRevalidations, gcs.ts"]
    t4["New generation, before the first cache read or write<br/>route handler: checkBuildInvalidation, base.ts → invalidateRouteCache, gcs.ts"]
    t5["New generation, checked when the handler is constructed (requests wait for it),<br/>or getUseCacheStats()<br/>use cache handler: checkBuildInvalidation, use-cache/gcs.ts"]
    t6["clearSharedCache(), if it deleted entries<br/>gcs.ts"]
    t8["Another instance's revalidation is read<br/>purgeServedAfterRevalidation, gcs.ts"]
    t7["Public API: clearEdgeCachePaths(),<br/>clearEdgeCache(), index.ts"]
  end

  t1 -- "first purge, awaited" --> keysPaths["clearKeys(tags) + clearPaths(paths)<br/>or nukeCache()<br/>(keys mode: clearKeys(tags) alone)"]
  t1 -- "second purge, timer" --> dp[DelayedPurges]
  t3 -- "background, not in keys mode" --> paths1["clearPaths(paths)"]
  t3 -- "re-purge, timer" --> dp
  dp --> keysPaths
  t2 -- "background" --> paths1
  t2 -- "both / keys mode, App Router entry: background, its _N_T_ path tag" --> keysPaths
  t4 -- "awaited before serving; retried by the background clean-up (up to 5 runs, about 1, 2, 4, 8 and 16 min after the failure) if it fails" --> deploy["purgeForNewBuild(): clearBuildKey(previous build's key),<br/>or nukeCache() when that build recorded none<br/>or CACHE_DEPLOY_PURGE=full"]
  t5 -- "awaited before serving" --> deploy
  deploy -- "previous build recorded a key" --> buildKey["One DELETE /keys/_NCH_BUILD_…,<br/>5 s timeout, ahead of other purges,<br/>sent again after 429 / 5xx (3 times in all)"]
  deploy -- "otherwise" --> nuke["nukeCache()"]
  buildKey --> queue
  t6 -- "background" --> nuke
  t7 --> keysPaths
  t7 -- "clearEdgeCache()" --> nuke
  keysPaths -- "nukeCache() (full purges)" --> one
  t8 -- "background, only paths this process served" --> paths1
  t8 -- "both / keys mode: background, only tags this process sent" --> keysPaths

  keysPaths --> fan["One DELETE per path / key,<br/>5 s timeout each, no retry"]
  paths1 --> fan
  fan -- "more paths than CACHE_PURGE_MAX_PATHS" --> one
  nuke --> one["One DELETE /cache,<br/>10 s timeout, sent again after 429 / 5xx<br/>(3 times in all)"]
  fan --> queue["PurgeQueue, one per target:<br/>CACHE_PURGE_CONCURRENCY in flight,<br/>repeats merged, pauses on 429 / 5xx"]
  one --> queue
  queue --> proxy[OUTBOUND_PROXY_ENDPOINT /rest/v0alpha1/cache]
```

### The purge queue

Every purge request a process sends goes through one `PurgeQueue`
(`src/edge/purge-queue.ts`).

Why it exists: one `revalidateTag()` purges every page that carries the tag, one
request per page. Started all together, the requests can exhaust the process's
sockets (`connect EMFILE`), so it cannot answer visitors until they finish.

Next constructs a handler, and so a clearer, per request, so the queue belongs
to the purge target and is shared by the whole process. A limit kept per clearer
would be a limit per request.

| Limit | Value | Set by |
|---|---|---|
| Requests in flight | 10 | `CACHE_PURGE_CONCURRENCY` (1 to 200) |
| Path purges waiting before one full purge replaces them | 200 | `CACHE_PURGE_MAX_PATHS` |
| Pause after a 429 or 5xx | `Retry-After`, or 1s doubling; at most 30s | `MAX_BACKOFF_MS` |
| Times a full purge is sent | 3 | `FULL_PURGE_ATTEMPTS` |
| Pauses in a row before giving up on what is waiting | 2 minutes in total | `GIVE_UP_AFTER_PAUSED_MS` |
| Longest a caller waits for its purge | 10s | `PURGE_WAIT_MS` |

#### Sending

- **Limit.** At most `CACHE_PURGE_CONCURRENCY` requests are in flight; the rest
  wait. A request's timeout runs from when it starts, not from when it was
  queued.
- **Repeats.** A path, key or full purge that is already waiting is not queued
  again; the callers share the one request. A purge already in flight is
  sent once more after it finishes, however many times it was asked for
  meanwhile. It is not joined, because the request in flight may have reached
  the CDN before the change the repeat is for.
- **Fan-out cap.** `clearPaths` sends one full purge instead, and logs a warning
  with the counts, when its distinct paths that are not already queued, plus the
  path purges already waiting, come to more than `CACHE_PURGE_MAX_PATHS`. A
  repeat of paths that are waiting adds nothing. Counting the waiting ones is
  what bounds the queue: the full purge absorbs them. This applies to every
  caller: first, second, learned-revalidation, ISR and `tags.json`-flush purges,
  and `clearEdgeCachePaths()`.
- **Full purges.** A full purge that has not started covers every path purge
  waiting with it, and any requested before it starts. That includes a full
  purge requested while another is in flight, which is sent after it. It goes
  ahead of everything waiting, so a new build's purge does not wait behind other
  purges. Key purges are still sent, after it.
- **Build key purges.** A new build's purge of the previous build's key
  (`enqueueBuildKeyPurge()`) also goes ahead of everything waiting and is sent
  again after a refusal like a full purge, but covers no path purge.

A site whose tags cover most of its pages, such as a menu rendered on every
page, gets a full purge on nearly every revalidation. That clears what the CDN
holds for the site, which then refills from the origin as pages are requested.

#### When the purge service refuses a request (429 or 5xx)

- **Pause.** The queue stops starting requests for the response's `Retry-After`,
  or 1s doubling per refusal in a row, in both cases at most 30s. Refusals of
  requests sent before the pause began count as the same burst. Purges waiting,
  and those requested during the pause, are kept and merged.
- **Recovery.** After the pause, purges are sent one at a time until the service
  answers a purge normally (a timeout does not count), then at the usual limit.
  Recovery also ends when a purge is requested with nothing waiting or in flight
  and the pause ended more than 30s ago: a single refusal would otherwise leave
  an empty queue in recovery, counting the next refusal as one more in a row
  however much later it came. Purges left waiting by a late pause timer, or
  behind requests that time out, still belong to the same recovery and go one at
  a time.
- **What is sent again.** A refused path or key purge is not. A refused full
  purge is, up to `FULL_PURGE_ATTEMPTS` times in all: it is one request standing
  for every path it absorbed, and because it goes to the front it is the first
  request after a pause, when a refusal is most likely. It goes back to the
  front and is sent after a pause (at least the 1s base, even if its refusal
  arrived after the pause it belonged to had ended). A full purge requested
  meanwhile shares the next attempt. If the last attempt is refused too, or it
  fails any other way, the paths it stood for are not purged and they are not
  sent again. So a new build's purge, and each run of the background clean-up's
  purge, can be up to three requests.
- **Giving up.** When the pauses of refusals in a row add up to
  `GIVE_UP_AFTER_PAUSED_MS` (the eighth refusal with the default doubling, fewer
  when `Retry-After` asks for longer pauses), the purges still waiting are
  failed with one warning, and a full purge refused at that point is not sent
  again. Without this a service that never recovers would get one request per
  pause for as long as purges waited. The sum is of the pauses asked for, not of
  time that has passed, so a timer that fires late on a throttled instance
  cannot trigger it. Afterwards the sum starts again: purges requested later are
  queued and get the same two minutes, while the pauses stay as long as they had
  become.
- **The pause timer keeps the process alive.** It is deliberately not unref'd,
  so a script that awaits a purge does not exit before it is sent. The cost is
  that a process with purges waiting, `next build` included, stays up until they
  are sent or given up on.

#### How long callers wait

A purge can wait for a slot or through pauses, and on Cloud Run the timer that
ends a pause can fire late. So callers that wait on a purge stop waiting after
`PURGE_WAIT_MS`, which is a full purge's own timeout. The purge stays queued and
is still sent.

| Caller | Waits |
|---|---|
| First purge of a revalidation (`purgeNow`) | 10s. Not at all when a pause has at least 10s left (`EdgeCacheClear.revalidationWaitMs`): nothing would be sent before it stopped waiting, and a CMS that retries on timeout would add to the load. Through a shorter pause it waits, so the purge goes out while the request is being served and the instance has CPU |
| Purge of a new build, before serving (both handlers): the previous build's key, or the whole cache | 10s, and only for the answer to the first request (`clearBuildKeyWithFirstAnswer()` or `nukeCacheWithFirstAnswer()`). A refused purge is sent again in the background |
| Background clean-up's purge (the job's `purgeKey`, or the whole cache) | 10s, or up to 20s when this process first waits on its own earlier attempt. It holds a lock while it waits |
| Shutdown flush of second purges | Until the deadline `flushSharedTagsMapping()` was given; warns if they are not all answered by then |
| Public `clearEdgeCachePaths()`, `clearEdgeCache()` | The real result, at most until the queue gives up |

A purge that outlasts its caller's wait counts as failed for that caller. A new
build whose full purge is answered after the 10s, or refused on its first
request, records it as pending for the background clean-up, which runs about a
minute later. If the queue got that purge through in the meantime, in the same
process, the clean-up counts it as sent and does not purge again. When the
clean-up runs in an instance that cannot know this, it sends one more
full purge.

A failed request's error is logged once, where it is sent; each background
caller that shared it also logs a one-line warning.

### Request shapes

From `edge-cache-clear.ts`:

| Purge | Request | Encoding |
|---|---|---|
| Path | `DELETE /rest/v0alpha1/cache/paths/<seg>` | path without its leading `/`, `encodeURIComponent` twice (`node/998` → `node%252F998`; `/` → `%252F`) |
| Key (tag) | `DELETE /rest/v0alpha1/cache/keys/<seg>` | `encodeURIComponent` twice |
| Full | `DELETE /rest/v0alpha1/cache` | – |

Path requests per ISR regeneration (`onRouteCacheSet` in `gcs.ts`), one `DELETE`
each:

| Entry | Paths purged | Requests |
|---|---|---|
| App Router page or route handler | the page (`/blog`) | 1 |
| Pages Router page | the page and its data route (`/_next/data/<buildId>/blog.json`), the data route only when `.next/BUILD_ID` is readable | 2 |
| Pages Router page under a default locale (`i18n`) | `/en/blog`, its data route, and `/blog`, where Next serves the default locale | 3 |

Without the data route, client-side navigation keeps getting the old props.
Without the unprefixed URL, the default locale's public URL keeps serving the
old page.

In `both` and `keys` modes, an App Router page or route handler is also purged
by key: the tag Next gives every response for its URL, `_N_T_<path>` spelled as
Next spells it (non-ASCII runs percent-encoded; `_N_T_/` and `_N_T_/index` for
the home page). That covers the page's RSC and prefetch variants, which share
the tag. The key is sent only if the stored entry carries it; keys mode then
sends no path. An entry without the tag is purged by path, as in `paths` mode. A
Pages Router page is purged by path in every mode.

Each path is named the way the CDN keys it: decoded (a cache key for `/what%3F`
is purged as `/what?`) and with the trailing slash Next serves.
`clearEdgeCachePaths()` applies the same trailing-slash rule to the paths a
caller passes and also drops any query string or fragment, since the CDN keys a
page by its path alone.

What gets grouped: paths are deduplicated per revalidation (`purgeTarget` in
`gcs.ts`) and per `clearPaths` call, and second purges due within 1s of each
other are merged per target (`delayed-purges.ts`). Across calls, the purge queue
merges repeats and limits requests in flight (above). Requests per second are
not limited; per-tenant limits are left to the platform.

## 5. Cache tags on responses (Surrogate-Key)

A key purge (`DELETE /keys/TAG`, section 4) removes only CDN copies stored with
that tag as a key. Unless `CACHE_SURROGATE_KEYS=off` (read per request),
`src/utils/surrogate-keys.ts` puts the tags of the cache entries each response
was built from in a `Surrogate-Key` header, so a tag's key purge removes every
page built from that tag. With the switch off, a tag's key purge removes only
pages whose app set the tag as a `Surrogate-Key` itself; path and full purges
work either way.

```mermaid
sequenceDiagram
  autonumber
  participant CDN
  participant N as Next.js + handler
  participant P as Purge API (OUTBOUND_PROXY_ENDPOINT)

  CDN->>N: GET /blog/x (CDN miss)
  N->>N: request start: an empty tag set for this request, and a wrapper on its writeHead
  N->>N: each cache read that hits, and each write, adds its entry's tags to the set
  N->>N: writeHead: if Cache-Control has a positive s-maxage, set Surrogate-Key
  N-->>CDN: page + Cache-Control + Surrogate-Key (tags as Next.js wrote them)
  CDN->>CDN: store the page with its keys (only with a positive s-maxage)
  Note over N,P: later, revalidateTag('posts')
  N->>P: DELETE /keys/posts
  P->>CDN: purge every page stored with the key posts
```

**Capture.** The module subscribes to Node's `http.server.request.start`
diagnostics channel. For each request it gives the async context a tag set
(`AsyncLocalStorage.enterWith`) and wraps that response's `writeHead`.
`recordResponseTags()` adds to the current request's set and ignores calls made
outside a request. Next can load the package more than once (`cacheHandler`,
`cacheHandlers`, bundled copies), so the state lives on `globalThis` under one
`Symbol.for` key and every copy shares one subscriber.

**Where tags come from.**

| Handler | When | Tags |
|---|---|---|
| Route (`recordRouteTags` in `base.ts`) | `get()` hit from storage or a build prerender, and `set()`, of a page, route handler or Pages Router entry (not `fetch` or image entries) | The entry's tags and its `x-next-cache-tags`. Pages Router entries (including `redirect` and `notFound`) get `_N_T_<path>` (`pagesRouterTags`), which Next gives only to App Router pages |
| `use cache` (`use-cache/gcs.ts`, `use-cache/file.ts`) | `get()` hit from storage, or from memory (GCS handler) | The entry's tags and the soft tags Next passes (the route's implicit `_N_T_` tags) |
| `use cache` | `set()` at run time | The entry's tags |

A miss, or an entry whose tags expired, records nothing. Recording runs inside
`get()`'s hit decision and before `set()`'s write, so it returns at once when no
request is being captured and catches its own errors: a tag list that can't be
read is skipped, and the hit or write goes ahead.

**At `writeHead`.** The header is set only when `Cache-Control` lets the CDN
store the response (`isCdnCacheable`: a positive `s-maxage`, and none of
`private`, `no-store`, `no-cache`). Pantheon's CDN does not store a response
with `max-age` alone (optimized images aside, which carry no tags), so such a
response gets no header and keys mode leaves it to browsers. The keys are the
request's tags plus the keys of any `Surrogate-Key` the app set and the tags of
any `Cache-Tag` (comma-separated), with `setHeader` or in `writeHead`'s own
headers, on any route. Pantheon's CDN takes keys only from `Surrogate-Key`, so a
`Cache-Tag` matters only through this. Tags and keys that are empty, longer than
256 characters, or not printable ASCII without spaces and commas are left out;
the rest are deduplicated and sorted, and the result replaces the header in both
places, since Node applies `writeHead`'s headers after `setHeader`. Tags are not
encoded, because the purge sends the same string.

**Build key.** Every response the header is set on also carries the build's
key (`src/utils/build-key.ts`): `_NCH_BUILD_` and the first 16 hex characters of
a SHA-256 of the generation (`BUILD_ID[:deploymentId]`), read once per process.
So does a response with no tags in `paths` and `both` modes, which carries it
alone, and an optimized image the CDN stores (`public` with a positive
`max-age`, `isStoredImage`). A response with no tags is still sent as
`private, no-store` in keys mode: the build key does not let a revalidation
reach it. Files under `/_next/static/` get none, since their names change with
their content, and neither does a process whose generation is a `fallback-*`.
A deploy purges the previous build's key (section 6). The key is not
remembered as sent, so a learned revalidation never purges it.

**Limits.** At most `CACHE_SURROGATE_KEYS_MAX` keys (default 380, at most 385),
the build key included, and 8,000 bytes are sent. Cloud Run drops any response
header line over 8,192 bytes without an error. On Pantheon the header reaches
the CDN with each key as a 20-character hash and up to 4 keys added, so at most
389 keys (385 from the app) fit. Over 389 the CDN gets no keys at all, so no
purge (tag, path or full) removes the page before it expires. An app header over
8,192 bytes is dropped before the platform adds its keys, so tag purges miss the
page; long tags reach that size well under the key limit.

**Shared renders.** Next can answer a request from another request's render, so
that request records no tags. It then gets the keys most recently built for the
same path (`recent`, at most 4 MB of heap per process by the handler's estimate,
the oldest paths dropped first). An entry is needed only while a render is
shared, so 4 MB holds over 3 times the 40 requests Cloud Run sends an instance
at once, even with every entry at its largest. An entry holds the keys within
the limits above, and whether tags were cut or left out, so in keys mode a
request that shares a cut render is sent as `private, no-store` too. Only a
response the CDN may store, with a status below 400 and a path of at most 2,048
characters, is remembered: requests for paths that do not exist, and very long
URLs, do not push real pages out. A path's entry is written at `writeHead` when
the request recorded tags of its own, and again when the response finishes if
more tags were recorded after the headers were sent.

**Responses outside the response cache.** A response with no recorded tags and
no `x-nextjs-cache` header never went through Next's response cache (a route
handler, API route or `getServerSideProps` page that set its own `s-maxage`, or
a `public/` file given one by `headers()`), so it can have no Next tags.
`untaggedResponseTags()` gives it three sets, spelled as `revalidatePath()`
spells them:
- `pathTags()` of the URL: `_N_T_/layout` and `_N_T_<prefix>/layout` for each
  path prefix including the whole path (what `getDerivedTags` in
  `next/dist/server/lib/implicit-tags.js` gives when applied to the URL; Next
  applies it to the route file), plus `_N_T_<path>` (`_N_T_/` and
  `_N_T_/index` for the home page) and `_N_T_<path>/page`, which Next does not
  give a URL but `revalidatePath(path, 'page')` sends, and which paths mode
  reached by purging the path.
- `routeFileTags()` of `match.definition.page` from Next's request metadata
  (`Symbol.for('NextInternalRequestMeta')` on the Node request):
  `getDerivedTags` of the App Router route file, such as
  `/api/products/[id]/route`, so `revalidatePath()` of a dynamic route reaches
  the response. A Pages Router page (no `/page` or `/route` suffix) gets none,
  as in Next.
- `pathTags()` of `rewrittenPathname` from the same metadata, which Next 16 sets
  after a rewrite in `next.config` or middleware and Next 15 does not.

When the request has no metadata, a warning is logged once per process and only
the URL's tags are given. `revalidationPath()` first removes `basePath` and
turns `/_next/data/<buildId>/<page>.json` into the page's path; Next removes
both from the request URL in some code paths and not others, so either form is
accepted. These tags are added to the app's own keys, are not remembered in
`recent` (they come from the request each time), and are counted in
`pathKeysAdded`. In the `sent` map, each URL of a route adds its own 3 keys (its
layout, path and `/page` tags, about 315 bytes for `/api/products/57`) and
shares the rest, so the 4 MB map holds the keys of about 13,000 such URLs before
it forgets the least recently sent. A response that has `x-nextjs-cache` but no
recorded tags (a shared render whose `recent` entry is gone, or Next 15
recording tags only after the headers went out) may have data tags, so it gets
no path tags and keys mode sends it as `private, no-store`.

**Keys mode (`CACHE_PURGE_MODE=keys`, the default).** For sites that rely on key
purges alone. `resolvePurgeMode()` reads the setting: unset or unknown gives
`keys`, or `paths` when `CACHE_SURROGATE_KEYS=off`; `paths` and `both` send the
same purges; and `keys` set with `CACHE_SURROGATE_KEYS=off` becomes `both`, with
a warning, because no response would carry its tags for a key purge to match. A
response with a positive `s-maxage` is sent as `private, no-store` when its keys
would not cover it:

| Reason | Where |
|---|---|
| Served from Next's response cache (`x-nextjs-cache`) with no tags recorded, and no `Surrogate-Key` or `Cache-Tag` set by the app, except under `/_next/static/` (content-hashed names) and the image optimizer (`/_next/image`, which a new build's purge reaches by the build key) | `setSurrogateKey` |
| A path tag is not valid (a path with a comma or space, or over 256 characters) | `setSurrogateKey` |
| A tag, or a key the app set, is not valid | `setSurrogateKey` |
| The tags are over either limit | `setSurrogateKey` |
| Setting the header threw | `failClosed` |
| The request started before the capture was installed (cold start without the `--import` preload), and the app set no valid `Surrogate-Key` or `Cache-Tag` within the limits, except under `/_next/static/` and `/_next/image` | `ServerResponse.prototype.writeHead` wrapper, and a wrapper on each response already in flight when the module loads, since Next's compression keeps the original `writeHead` |

Each one counts in `noStoreOverrides` and logs a JSON warning with a severity,
at most once per path per minute and 100 times a minute in all, so a busy route
does not log one line per request. Outside keys mode, invalid tags are left out
and the keys within the limits are sent, each with a warning, and responses
from the response cache with no tags and no `Surrogate-Key` or `Cache-Tag` of
their own are sent unchanged.

**`CACHE_STALE_NO_CDN=on`** (independent of the other switches) sends a GET or
HEAD response with a positive `s-maxage` that Next marks `x-nextjs-cache: STALE`
as `public, max-age=0, must-revalidate`, except optimized images, so the CDN
never stores a page already known to be stale.

**Metrics.** Each process logs one JSON line every 60s with the counts since the
last line (`responsesWithKeys`, `keysPerResponse`, `truncations`,
`pathKeysAdded`, `noStoreOverrides`, `staleKeptOutOfCdn`). The metrics line is
not logged when every count is zero.

## 6. Deploys (new generation)

```mermaid
sequenceDiagram
  autonumber
  participant N as Each process (once, before its first cache read or write)
  participant G as GCS
  participant P as Purge path
  participant CDN

  N->>N: generation = BUILD_ID[:deploymentId]<br/>(fallback-NOW if neither .next/BUILD_ID nor a build ID in .next/build-manifest.json is readable from the working directory)
  alt generation is fallback-*
    N->>N: warn and skip the check (it does not read, delete, purge or write anything)
  end
  N->>G: read build-meta.json
  alt generation differs (or the stored metadata is not valid JSON)
    alt the previous build-meta.json records a buildKey, and CACHE_DEPLOY_PURGE is not full
      N->>P: purge the previous build's key, before serving (waits up to 10 s for the first answer, none without OUTBOUND_PROXY_ENDPOINT)
      P->>CDN: purge every response stored with that key
    else no buildKey recorded (a version without build keys, CACHE_SURROGATE_KEYS=off), or CACHE_DEPLOY_PURGE=full
      N->>P: full purge, before serving (as above)
      P->>CDN: purge everything
    end
    N->>G: create route-cache-cleanup.json for this generation (conditional write, left alone if it is already this generation's, replaced if another's), noting a failed purge as purgePending, with the key it was for as purgeKey (none for a full purge), first retried 1 min later (on an existing job too, with a fresh count of retries, unless that job already owes a purge). A job for this generation created before the replaced build was recorded was left by an earlier deploy of the same build (a rollback to a version that ignores the job, then a redeploy), and is replaced
    alt keys mode
      N->>G: prune revalidations.json to those since the previous build's builtAt or newer than CACHE_REVALIDATIONS_MAX_AGE_DAYS (default 31), whichever keeps more, deleting nothing else (background). The bucket deletes objects 30 days after they are written, so no fetch-cache entry predates a pruned revalidation
    else paths, both
      N->>G: prune revalidations.json to those since the previous build's builtAt (when its prerenders were written, or when it was first recorded if the image's file times were reset to 1980), deleting fetch-cache entries under the pruned tags first (background, skipped if the previous build-meta.json has no builtAt)
    end
    N->>G: write build-meta.json, with this build's buildKey unless CACHE_SURROGATE_KEYS=off
  else build-meta.json missing
    N->>G: write build-meta.json (no wipe, no purge)
  else build-meta.json cannot be read
    N->>N: build-meta.json is not written, and the next handler runs the check again
  end
  Note over N: Requests are served from here on. The rest runs in the background, after a new generation and on every start whose generation is current (and again at most once a minute on route-cache reads)
  opt route-cache-cleanup.json exists for this generation, and its lock is free or expired
    N->>G: take the lock (conditional write: owner, expiresAt = now + 60 s), read it back
    N->>P: the same purge again (purgeKey, or the whole cache) if purgePending and purgeRetryAt has passed (1 min after the failed purge, then 1, 2, 4 and 8 min after each failed retry, and a job with only the purge left is not locked until then). Give up with an error after 5 runs that tried. An instance without OUTBOUND_PROXY_ENDPOINT drops it with a warning
    N->>G: delete route-cache/* one listed page (1,000) at a time from the recorded cursor, at most CACHE_INVALIDATION_DELETE_CONCURRENCY (50) in flight, skipping objects stamped with this generation. Each delete has ifGenerationMatch on the listed version. Skipped with CACHE_BUILD_INVALIDATION=off
    N->>G: after each page is listed (before its deletes) and after each page is done, stop if the job's GCS generation changed or the job is gone (taken over, finished, or replaced by a newer deploy), unless it is still this generation's job (another instance noted a failed purge on it: kept, and the job stays owed for a later run). A newer deploy replaces the job before any of its instances serves, so a listed page holding its entries is not deleted from. Every 15 s, also checked after each batch of deletes, renew the lock and record the cursor and totals, and at most every 5 min, log the progress
    opt paths or both mode (keys mode leaves tags.json as it is)
    N->>G: unless route-cache-cleanup-removals.json already holds this job's removals (same generation and job createdAt, saved by an earlier run that stopped part-way), read tags.json's route keys (starting with /), list route-cache/ again, and as each page arrives decide to remove the keys whose object is not this generation's. Fetch keys stay. Save the decisions, with each object's GCS generation at the time, to route-cache-cleanup-removals.json, written only over the version read at the start of the prune. If another run of this job saved its decisions first, use those, whose removals may already be stored
    N->>G: queue the removals through the tags buffer and flush. They count as stored when no tags.json write failed during the flush and no updates were dropped (removals whose write fails are unqueued, so a later write does not store them). Once stored, list route-cache/ again and add back, with the tags each entry holds, the removed keys whose object is now this generation's or has a different GCS generation than at the decision (cached after its key was decided, by this build or by a newer one that replaced the job), and flush. A run that loses the job after its removals are stored still adds back before stopping, since its removals may have been written to tags.json after the new holder's add-back. A run that stops before the add-back is stored leaves the saved removals for the next run. Once the job is marked pruned, route-cache-cleanup-removals.json is deleted if it still holds this job's removals, at the GCS generation read
    end
    N->>G: delete route-cache-cleanup.json (ifGenerationMatch) and log the totals, or, if the purge is still owed, release the lock and leave the job for a later run
  end
  Note over N,G: The use cache handler checks use-cache/_build-meta.json when it is constructed and sends its own purge, of the buildKey that file records or else the whole cache, so a process that starts before both metadata files record the new build sends two purges (_build-meta.json is rewritten right after its purge, so its window is shorter). Unlike the route handler it has no fallback-* skip, so a process whose build ID can't be read purges the whole CDN on every start and on every getUseCacheStats() call. It deletes no entries (each records its generation, and one from another generation is deleted when read), rewrites _build-meta.json on every start, and retries the check on its next read or write when the file cannot be read.
```

The check runs once per process, and any difference counts as a new generation,
not only a newer one. Every process that starts before `build-meta.json` holds
its generation purges and creates the job (the second finds it already there).
Only the one holding the job's lock deletes. A process that dies after the purge
but before `build-meta.json` is written leaves the new build undetected, so the
next process purges again. A process that dies after `build-meta.json` is
written leaves the job, which a later instance resumes once the lock expires.
While two revisions serve at once (a
rollout, a traffic split, a rollback), a cold start on either one purges the
CDN, replaces the job with its own generation's and writes its own generation
back; the instance working on the other generation's job stops before it deletes
from the next page it lists. Neither revision serves the other's route entries
(each is stamped with its generation), so the two overwrite each other's entries
instead and miss more often until one revision is left. Old-revision instances
can still serve old pages that the CDN caches after the new revision's purge. A
revision older than 0.14.0 ignores the job and deletes all of `route-cache/`
before serving, as before.

A process that falls back to `fallback-<Date.now()>` has a generation no other
process shares, so each such cold start would fully purge the CDN and start a
clean-up of `route-cache/`. The check is skipped for such a generation instead,
with a warning, and `build-meta.json` is left as it is. Such a process can't
detect a deploy, and it serves route entries whatever generation they carry (its
own is unique, so it would otherwise never hit).

## 7. Known gaps

| Gap | Effect |
|---|---|
| Second and background purges run on timers | Late under request-based CPU; lost on shutdown without `flushSharedTagsMapping()`. Even with it, a second purge whose revalidation is stored only during the flush is sent only if the purge flush has not yet taken its batch; otherwise it stays on the unref'd timer and is lost. A `tags.json`-flush purge (`purgeMissedRevalidations`; not sent in keys mode) that is already due is started but not awaited. The purge each instance sends when it learns of a revalidation covers most of this |
| Revalidation first seen on an instance's first read of `revalidations.json` | That instance sends no purge for pages it served before, or while, its first read was in flight (`get()` serves after 2s without waiting for the read to finish). Only the second purge covers them |
| Build-prerender hits are not recorded in `servedAt` | `onServed` runs only on the GCS-hit path of `get()` in `base.ts`, not when it returns a build prerender. An instance that serves an old prerendered page before it learns of the revalidation skips that page in its own purge, and only the timer-based second purge covers it. Not in keys mode, where that purge is by the keys the instance sent, build-prerender hits included |
| `use cache` tag reload is background | A tag revalidated on another instance can be missed by this instance's `use cache` reads for up to about one refresh interval plus the reload's GCS round trip (see below) |
| GCS stall longer than the second-purge delay | An instance still serving without the revalidation can re-cache the old page after the last purge |
| Route-cache delete fails part-way | Deletes that still fail after their retry are counted and logged when the job finishes (counts by status, the fix); the next deploy deletes them. A listing that still fails releases the lock with the cursor, and a later instance resumes. Objects left over are never served, since their generation stamp differs, but take up storage meanwhile; with a permission problem every deploy fails the same way |
| Route keys added back after the prune | An entry that can't be read when its key is added back is logged as a warning, and a later run does not retry it. Until that page is cached again, revalidating its tags does not purge it from the CDN by path. Keys mode skips the prune. An add-back that is not stored stops the run, and the next run retries it from the saved removals |
| Route keys missing during the prune | The prune runs while the new build serves. A key whose page the new build cached after its removal was decided is out of `tags.json` from when the removals are stored until the add-back listing of `route-cache/` reaches it and is flushed, which with a large bucket or throttled CPU can take minutes. Revalidating its tags meanwhile purges the tags as CDN keys but not that page's path. Keys mode skips the prune. |
| Prune holder replaced mid-prune | A holder that stalls past the 60s lock while writing its removals can store them after the new holder added keys back. It adds back itself before stopping; if that listing fails or the process stops first, those pages lose their keys until cached again |
| Background delete under request-based CPU | Cloud Run throttles CPU between requests, so the delete only moves forward while requests arrive. On a site that scales to zero the job waits for the next request; old objects take up storage meanwhile, but are not served |
| Clean-up totals after a crash | A run that stops without releasing the lock (process killed) loses the counts since its last renewal, about 15s of work, so the final totals undercount deletes |
| Clean-up lists `route-cache/` three times | The delete, the prune's decisions and the add-back each list every object. The deletes take most of the run time, but under throttled CPU each listing adds to how long the lock must be held |
| `build-meta.json` write fails | The check is retried by the next handler, so each request purges the CDN again (the job already exists, so the delete is not started again) until a write succeeds. The clean-up then starts only from route-cache reads, at most once a minute |
| Two revisions serving at once | Cold starts on either revision replace the clean-up job and fully purge in turn, so each deletes the other's entries and the CDN can cache old instances' pages after the new revision's purge (section 6) |
| GCS read and write failures | A failed read is a silent miss, so the page is served from its build prerender if it has one, and re-rendered otherwise. A failed write is logged, but `set()` still records the tags and sends the ISR purge for an entry that was not stored |
| Pending `tags.json` additions dropped | After 10 minutes of failed flushes, or at shutdown without `flushSharedTagsMapping()`, the keys are dropped and later revalidations of their tags don't purge those pages. Keys mode queues none |
| `tags.json` loses route keys only at a deploy | Within one build, every URL cached adds keys (including junk URLs and case variants), so the object grows until the next deploy, and every revalidation downloads all of it. Keys mode neither writes nor reads it |
| Switching from keys mode back to `paths` or `both` | `tags.json` was not written while keys mode was on, so it lacks the keys of everything cached since the switch until each is cached again. Until then a revalidation's path purges miss those pages, and a deploy's prune of `revalidations.json` does not delete those fetch entries: one cached before a revalidation of its tag, and not cached again since, is served again once that revalidation is pruned |
| Build ID unreadable (`fallback-*`) | The route handler skips the build check (warning on every start): a deploy neither deletes nor purges for it, and it serves route entries from any generation. The `use cache` handler has no such skip: it purges the whole CDN and rewrites `_build-meta.json` on every start and `getUseCacheStats()` call, and other processes delete its entries when they read them |
| `revalidations.json`, `use-cache/_tags.json` keep growing | `revalidations.json` is pruned only at a deploy, and outside keys mode never when the previous build recorded no `builtAt`, or recorded a 1980 `builtAt` (0.14.0 or earlier on an image whose file times were reset). In keys mode it keeps at least `CACHE_REVALIDATIONS_MAX_AGE_DAYS` (31) of revalidations. `_tags.json` and each process's tag timestamps are never pruned. Old-generation `use cache` objects are deleted only when read |
| `use cache` tag write fails | `updateTags()` still resolves. The retry runs on an unref'd timer that `flushSharedTagsMapping()` does not flush, so it can be late or lost |
| A refused path or key purge is not sent again | After a 429 or 5xx, or a timeout, the page stays in the CDN until it expires or is purged again. Only a full purge is sent again, and only after a 429 or 5xx (section 4, the purge queue) |
| A purge over `CACHE_PURGE_MAX_PATHS` clears the whole CDN cache | A tag on more than 200 pages purges every page of the site, tagged or not, and the origin serves them until the CDN refills. Raise the limit to purge by path. Keys mode sends revalidations no paths, so this does not apply to them |
| Learned-revalidation purge limits | Needs `OUTBOUND_PROXY_ENDPOINT` (no `servedAt` otherwise) and forgets paths past the 5000 most recent. For `revalidatePath('/', 'layout')` it sends one `DELETE` per remembered path, or one full purge when there are more than `CACHE_PURGE_MAX_PATHS`. In keys mode it remembers sent keys instead, within 4 MB of heap, least recently sent forgotten first, and `revalidatePath('/', 'layout')` is one `DELETE` of `_N_T_/layout` |
| `clearSharedCache()` | Purges the CDN only if it deleted entries. It deletes `tags.json` while the static-route entries it keeps stay, so revalidations no longer find them. It leaves `use-cache/` and `revalidations.json` |

More on the `use cache` gap. A read on this instance can return outdated data
when all of these hold:

- Another instance revalidated the tag, for example `revalidateTag` from a
  server action or webhook.
- The render makes no read through the route cache handler. Any `get()` there (a
  static or ISR page or route handler, a cached `fetch`) waits up to
  `REFRESH_WAIT_MS` (2s, `src/handlers/gcs.ts`) for `revalidations.json` and
  copies it into `tagsManifest`, which `invalidatedAt()` checks. A dynamic page
  or route handler whose only caching is `use cache` makes no such read.
- This instance's `_tags.json` reload has not picked up the revalidation yet.
  `refreshTags()` starts a reload at most once per interval and returns at once,
  so requests before the next reload, and the ones that arrive while it runs,
  see the old timestamps.

It shows up most for popular entries, which tend to still be in memory. The
reload itself is one or two GCS round trips, usually tens of milliseconds.
Awaiting it would fix this but push cached results out of the static stage of
cached navigations, which costs more than the short window.
