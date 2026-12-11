/**
 * Puts each response's Next.js cache tags in a `Surrogate-Key` header so the
 * CDN can purge by tag. On unless CACHE_SURROGATE_KEYS=off, read per request.
 * A cacheable response with no Next.js tags (a route handler or
 * getServerSideProps page with its own s-maxage) gets the path and layout tags
 * Next.js gives an App Router response, so revalidatePath() reaches it.
 * CACHE_STALE_NO_CDN=on also keeps stale responses out of the CDN. Every
 * response the CDN may store, optimized images included, also carries the
 * build's key (build-key.ts), which the next deploy purges.
 *
 * Node publishes `http.server.request.start` synchronously before calling the
 * request listener. The subscriber opens a per-request context there with
 * AsyncLocalStorage.enterWith, so get()/set() calls for that request can
 * record tags, and wraps the response's writeHead to set the header.
 *
 * Known gap: requests that start before Next loads the cache handler get no
 * header. Preloading this module with NODE_OPTIONS=--import closes the gap.
 * To cover the gap in keys-only purge mode, writeHead is also wrapped on
 * ServerResponse.prototype and on responses in flight at load, and a
 * cacheable response is sent as `private, no-store`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import diagnosticsChannel from 'node:diagnostics_channel';
import { ServerResponse } from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { isSurrogateKeysSwitchOn, resolvePurgeMode } from '../edge/purge-mode.js';
import { currentBuildSurrogateKey } from './build-key.js';
import { createLogger } from './logger.js';
import { loadSiteUrlConfig } from './site-urls.js';

const log = createLogger('SurrogateKeys');

const CHANNEL = 'http.server.request.start';
const HEADER = 'Surrogate-Key';
/**
 * Heap the map from pathname to keys for shared renders may use per process.
 * An entry is needed only while a render is shared, so this holds about 145
 * entries of the largest size, over 3 times the 40 requests Cloud Run sends
 * an instance at once.
 */
const RECENT_MAX_BYTES = 4 * 1024 * 1024;
/** V8 heap measured for one entry beyond its characters (Map slot, object, keys array), rounded up... */
const ENTRY_OVERHEAD_BYTES = 350;
/** ...and for each key beyond its characters (string header, array slot). */
const KEY_OVERHEAD_BYTES = 48;
/**
 * Heap the map from key to last-sent time may use per process, for purges of
 * revalidations made by other processes: about 38,000 keys of 30 characters.
 */
const SENT_KEYS_MAX_BYTES = 4 * 1024 * 1024;
/** V8 heap measured for one entry of that map beyond its key's characters (73 bytes), rounded up. */
const SENT_KEY_OVERHEAD_BYTES = 80;
/** Longest path whose keys are remembered; a longer path is a map key of many KB for one rare URL. */
const MAX_REMEMBERED_PATH_LENGTH = 2048;
/** Longest tag kept; Next.js's own limit for a tag (NEXT_CACHE_TAG_MAX_LENGTH). */
const MAX_TAG_LENGTH = 256;
/**
 * Cloud Run drops a response header line over 8,192 bytes. On Pantheon the
 * header reaches the CDN with each key as a 20-character hash plus a space,
 * and up to 4 keys are added, so at most 389 keys fit, 385 from the app. Over
 * 389, the CDN stores the page without keys and a purge can't remove it.
 */
export const SURROGATE_KEYS_CEILING = 385;
export const DEFAULT_SURROGATE_KEYS_MAX = 380;
/** Longest Surrogate-Key value sent; Cloud Run drops a value over 8,175 bytes. */
export const SURROGATE_KEY_MAX_BYTES = 8000;
/** How often the metrics summary line is logged. */
const METRICS_INTERVAL_MS = 60_000;
/** Per-response warnings: one per path per interval, and at most this many per interval in all. */
const WARNINGS_PER_INTERVAL = 100;
/** Upper bounds of the keys-per-response histogram buckets. */
const KEYS_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1000];

/** Counts since the last summary line. */
export interface SurrogateKeyMetrics {
  /** Responses sent with a Surrogate-Key header. */
  responsesWithKeys: number;
  /** Responses per number of keys, by bucket upper bound (`le5`: 2 to 5 keys). */
  keysPerResponse: Record<string, number>;
  /** Responses whose tags were over CACHE_SURROGATE_KEYS_MAX keys or SURROGATE_KEY_MAX_BYTES bytes. */
  truncations: number;
  /** Cacheable responses with no Next.js tags that were given the path and layout keys for their URL. */
  pathKeysAdded: number;
  /** Cacheable responses sent as `private, no-store` because they could not be purged by key. */
  noStoreOverrides: number;
  /** Stale responses sent as `max-age=0` (CACHE_STALE_NO_CDN). */
  staleKeptOutOfCdn: number;
}

function emptyMetrics(): SurrogateKeyMetrics {
  return {
    responsesWithKeys: 0,
    keysPerResponse: {},
    truncations: 0,
    pathKeysAdded: 0,
    noStoreOverrides: 0,
    staleKeptOutOfCdn: 0,
  };
}

interface RequestTags {
  tags: Set<string>;
  /** Set at writeHead: the CDN may store the response, so a request that shares its render needs its keys. */
  rememberable?: boolean;
  /** How many tags the remembered keys were built from, so the finish handler builds them again only if more arrived. */
  rememberedSize?: number;
}

/** A path's captured tags as surrogateKeysFor returned them: at most the keys one header can carry. */
type CapturedKeys = ReturnType<typeof surrogateKeysFor>;

interface CaptureState {
  storage: AsyncLocalStorage<RequestTags>;
  /** Most recent keys per pathname, for requests that shared another request's render. */
  recent: Map<string, CapturedKeys>;
  /** Heap the entries of `recent` use, as heapEstimate counts it. */
  recentBytes: number;
  /** When this process last sent a CDN-cacheable response carrying each key, least recently sent first. */
  sent: Map<string, number>;
  /** Heap the entries of `sent` use, by SENT_KEY_OVERHEAD_BYTES. */
  sentBytes: number;
  subscriber: ((message: unknown) => void) | null;
  metrics: SurrogateKeyMetrics;
  metricsTimer: NodeJS.Timeout | null;
  /** Responses that got a per-request context; the prototype wrapper skips them. */
  captured: WeakSet<ServerResponse>;
  /** Responses already in flight at load whose writeHead was wrapped. */
  inFlight: WeakSet<ServerResponse>;
  /**
   * ServerResponse.prototype.writeHead before the boot-gap wrapper, while the
   * wrapper is installed.
   */
  originalWriteHead: ServerResponse['writeHead'] | null;
  /** Paths warned about in the current interval, and when the interval started. */
  warned: { since: number; paths: Set<string> };
  /** Whether a response without Next's request metadata has been warned about. */
  warnedNoRequestMeta?: boolean;
}

// Next can load this package more than once (cacheHandler, cacheHandlers, bundled copies):
// every copy must share one storage and one subscriber.
const STATE_KEY = Symbol.for('@pantheon-systems/nextjs-cache-handler/surrogate-keys');

function getState(): CaptureState {
  const holder = globalThis as unknown as Record<symbol, CaptureState | undefined>;
  holder[STATE_KEY] ??= {
    storage: new AsyncLocalStorage<RequestTags>(),
    recent: new Map(),
    recentBytes: 0,
    sent: new Map(),
    sentBytes: 0,
    subscriber: null,
    metrics: emptyMetrics(),
    metricsTimer: null,
    captured: new WeakSet(),
    inFlight: new WeakSet(),
    originalWriteHead: null,
    warned: { since: 0, paths: new Set() },
  };
  return holder[STATE_KEY];
}

export function isSurrogateKeyCaptureEnabled(): boolean {
  return isSurrogateKeysSwitchOn();
}

/** Most keys per response, from CACHE_SURROGATE_KEYS_MAX (1 to SURROGATE_KEYS_CEILING). */
export function resolveSurrogateKeysMax(raw: string | undefined = process.env.CACHE_SURROGATE_KEYS_MAX): number {
  const parsed = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(parsed)
    ? Math.min(SURROGATE_KEYS_CEILING, Math.max(1, Math.floor(parsed)))
    : DEFAULT_SURROGATE_KEYS_MAX;
}

/** Purging by key alone: a cacheable response the keys can't reach must not be stored. */
function isKeysOnlyPurge(): boolean {
  return resolvePurgeMode() === 'keys';
}

/**
 * Remembers that a response the CDN may store went out carrying `keys` at
 * `at`, so a revalidation this process learns of later is purged by key only
 * where this process has sent a response with the same key. Called for each
 * such response in the `both` and `keys` purge modes. The least recently sent
 * keys are forgotten first.
 * @internal
 */
export function rememberSentKeys(keys: readonly string[], at: number = Date.now()): void {
  const state = getState();
  // A copy of an older version of this package may have created the state without these.
  state.sent ??= new Map();
  state.sentBytes ??= 0;
  for (const key of keys) {
    // Moved to the end, so the map stays in order of last send.
    if (!state.sent.delete(key)) {
      state.sentBytes += key.length + SENT_KEY_OVERHEAD_BYTES;
    }
    state.sent.set(key, at);
  }
  for (const oldest of state.sent.keys()) {
    if (state.sentBytes <= SENT_KEYS_MAX_BYTES) {
      break;
    }
    state.sent.delete(oldest);
    state.sentBytes -= oldest.length + SENT_KEY_OVERHEAD_BYTES;
  }
}

/** @internal Test hook: forgets the keys remembered as sent. */
export function resetSentKeysForTests(): void {
  const state = getState();
  state.sent?.clear();
  state.sentBytes = 0;
}

/** @internal Test hook: how many keys are remembered as sent, and the heap they are counted at. */
export function sentKeysSizeForTests(): { keys: number; bytes: number } {
  const state = getState();
  return { keys: state.sent?.size ?? 0, bytes: state.sentBytes ?? 0 };
}

/** When this process last sent a CDN-cacheable response carrying `key`, if it still remembers. */
export function lastSentWithKey(key: string): number | undefined {
  return getState().sent?.get(key);
}

/** Counts since the last summary line. */
export function getSurrogateKeyMetrics(): SurrogateKeyMetrics {
  return getState().metrics;
}

/**
 * Logs one JSON line with the counts since the last one, for Grafana Loki or Cloud Logging,
 * and starts a new count. A line is not logged when nothing happened.
 */
export function flushSurrogateKeyMetrics(): SurrogateKeyMetrics | null {
  const state = getState();
  const metrics = state.metrics;
  state.metrics = emptyMetrics();
  if (
    !metrics.responsesWithKeys &&
    !metrics.truncations &&
    !metrics.pathKeysAdded &&
    !metrics.noStoreOverrides &&
    !metrics.staleKeptOutOfCdn
  ) {
    return null;
  }
  console.log(
    JSON.stringify({
      severity: 'INFO',
      message: 'nextjs-cache-handler surrogate-key metrics',
      logger: 'SurrogateKeys',
      intervalSeconds: METRICS_INTERVAL_MS / 1000,
      ...metrics,
    })
  );
  return metrics;
}

function countKeys(count: number): void {
  const { metrics } = getState();
  const bound = KEYS_BUCKETS.find((max) => count <= max);
  const bucket = bound === undefined ? `gt${KEYS_BUCKETS[KEYS_BUCKETS.length - 1]}` : `le${bound}`;
  metrics.responsesWithKeys++;
  metrics.keysPerResponse[bucket] = (metrics.keysPerResponse[bucket] ?? 0) + 1;
}

/** Whether a request is being captured here, so recording tags would have an effect. */
export function isRecordingResponseTags(): boolean {
  return getState().storage.getStore() !== undefined;
}

/**
 * Records the tags in each list against the HTTP request currently being handled, if any. Never
 * throws, and a list that can't be read does not stop the others: callers record inside their cache
 * hit and write decisions, which a failure here must not change.
 */
export function recordResponseTags(...lists: (Iterable<string> | undefined | null)[]): void {
  const context = getState().storage.getStore();
  if (!context) {
    return;
  }
  for (const tags of lists) {
    try {
      for (const tag of tags ?? []) {
        if (typeof tag === 'string' && tag) {
          context.tags.add(tag);
        }
      }
    } catch (error) {
      log.warn('Could not record response tags:', error);
    }
  }
}

const IMPLICIT_TAG_PREFIX = '_N_T_';
const OUT_OF_CLASS_CHAR = /[^\t\x20-\x7e]/;
const OUT_OF_CLASS_RUN = /[^\t\x20-\x7e]+/g;

/** Copy of Next 16's encodeHeaderSafe (server/lib/encode-header-safe.ts); Next 15 has none to import. */
function encodeHeaderSafe(tag: string): string {
  return OUT_OF_CLASS_CHAR.test(tag) ? tag.replace(OUT_OF_CLASS_RUN, (run) => encodeURIComponent(run)) : tag;
}

/**
 * The implicit tags for a Pages Router page, which Next gives App Router pages only:
 * `_N_T_<path>` spelled as Next 16's revalidatePath spells it, `/` and `/index` for the home page.
 */
export function pagesRouterTags(pagePath: string): string[] {
  const tag = `${IMPLICIT_TAG_PREFIX}${encodeHeaderSafe(pagePath.replace(/\/$/, '') || '/')}`;
  if (tag === `${IMPLICIT_TAG_PREFIX}/` || tag === `${IMPLICIT_TAG_PREFIX}/index`) {
    return [`${IMPLICIT_TAG_PREFIX}/`, `${IMPLICIT_TAG_PREFIX}/index`];
  }
  return [tag];
}

/**
 * Keys for a URL, for a response with no Next tags: the tags Next gives an App
 * Router response for its URL (getDerivedTags in
 * next/dist/server/lib/implicit-tags.js): `_N_T_/layout`, a layout tag for
 * each path segment and `_N_T_<path>`. Also `_N_T_<path>/page`, which Next
 * does not give a URL, so revalidatePath(path, 'page') reaches the response,
 * as in paths mode. Tags with a dynamic segment (`/blog/[slug]/page`)
 * come from routeFileTags.
 */
export function pathTags(pathname: string): string[] {
  const path = encodeHeaderSafe(safeDecode(pathname).replace(/\/+$/, '')) || '/';
  const tags = [`${IMPLICIT_TAG_PREFIX}/layout`];
  if (path === '/' || path === '/index') {
    return [...tags, `${IMPLICIT_TAG_PREFIX}/`, `${IMPLICIT_TAG_PREFIX}/index`, `${IMPLICIT_TAG_PREFIX}/page`];
  }
  for (let end = path.indexOf('/', 1); ; end = path.indexOf('/', end + 1)) {
    const prefix = end === -1 ? path : path.slice(0, end);
    tags.push(`${IMPLICIT_TAG_PREFIX}${prefix}/layout`);
    if (end === -1) {
      break;
    }
  }
  tags.push(`${IMPLICIT_TAG_PREFIX}${path}`, `${IMPLICIT_TAG_PREFIX}${path}/page`);
  return tags;
}

/**
 * The tags Next derives from an App Router route file (`/blog/[slug]/page`, `/api/items/[id]/route`): `_N_T_/layout`,
 * a layout tag for each segment of the file's path, and the file's own `/page` or `/route` tag, as getDerivedTags
 * in next/dist/server/lib/implicit-tags.js spells them. revalidatePath('/blog/[slug]', 'page') and
 * revalidatePath('/blog/[slug]', 'layout') then reach the response. A Pages Router page gets none: Next gives
 * Pages Router pages no implicit tags.
 */
export function routeFileTags(page: string): string[] {
  if (!page.startsWith('/') || !(page.endsWith('/page') || page.endsWith('/route'))) {
    return [];
  }
  const tags = [`${IMPLICIT_TAG_PREFIX}/layout`];
  for (let end = page.indexOf('/', 1); ; end = page.indexOf('/', end + 1)) {
    const prefix = end === -1 ? page : page.slice(0, end);
    const tag = prefix.endsWith('/page') || prefix.endsWith('/route') ? prefix : `${prefix}/layout`;
    tags.push(encodeHeaderSafe(`${IMPLICIT_TAG_PREFIX}${tag}`));
    if (end === -1) {
      break;
    }
  }
  return tags;
}

/** The property Next keeps its request metadata in, on the Node request (NEXT_REQUEST_META in next/dist/server/request-meta.js). */
const NEXT_REQUEST_META = Symbol.for('NextInternalRequestMeta');

interface NextRequestMeta {
  /** The route that served the request: `match.definition.page` is its file path, such as `/blog/[slug]/page`. */
  match?: { definition?: { page?: unknown } };
  /** The path a rewrite sent the request to (Next 16; Next 15 does not record it). */
  rewrittenPathname?: unknown;
}

/**
 * The route file that served the request and, after a rewrite, the path it was rewritten to, from Next's
 * request metadata. Undefined when the request has no metadata: not served by Next, or a Next version that
 * keeps the metadata elsewhere.
 */
function nextRouteOf(request: IncomingMessage): { page?: string; rewrittenPathname?: string } | undefined {
  const meta = (request as unknown as Record<symbol, NextRequestMeta | undefined>)[NEXT_REQUEST_META];
  if (!meta || typeof meta !== 'object') {
    return undefined;
  }
  const page = meta.match?.definition?.page;
  const rewritten = meta.rewrittenPathname;
  return {
    page: typeof page === 'string' ? page : undefined,
    rewrittenPathname: typeof rewritten === 'string' && rewritten.startsWith('/') ? rewritten : undefined,
  };
}

/**
 * Keys for a response with no Next tags: those of the URL the visitor
 * requested, those of the path a rewrite sent the request to (Next 16), and
 * those of the App Router route file that served the request.
 */
function untaggedResponseTags(request: IncomingMessage, pathname: string): string[] {
  const tags = pathTags(revalidationPath(pathname));
  const route = nextRouteOf(request);
  if (!route) {
    warnNoRequestMeta(pathname);
    return tags;
  }
  if (route.rewrittenPathname) {
    tags.push(...pathTags(revalidationPath(route.rewrittenPathname)));
  }
  if (route.page) {
    tags.push(...routeFileTags(route.page));
  }
  return tags;
}

/** Warns once per process: without Next's request metadata, only the URL's keys are given. */
function warnNoRequestMeta(pathname: string): void {
  const state = getState();
  if (state.warnedNoRequestMeta) {
    return;
  }
  state.warnedNoRequestMeta = true;
  log.warn(
    `${pathname}: Next.js request metadata not found, so responses without Next tags get only the keys of their URL, ` +
      `not those of their route file or rewrite destination: revalidatePath() of a dynamic route does not reach them`
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const DATA_ROUTE = /^\/_next\/data\/[^/]+(\/.*)\.json$/;

/**
 * The path revalidatePath would name for a request's pathname: without basePath, and a Pages Router data
 * route (`/_next/data/<buildId>/<page>.json`) as its page. Next strips both from the request URL in some
 * code paths and not others, so either form is accepted.
 */
function revalidationPath(pathname: string): string {
  let path = pathname;
  const { basePath } = loadSiteUrlConfig(undefined);
  if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) {
    path = path.slice(basePath.length) || '/';
  }
  const data = DATA_ROUTE.exec(path);
  if (data) {
    path = data[1] === '/index' ? '/' : data[1];
  }
  return path;
}

/** Tags carried in a cached route entry's `x-next-cache-tags` header. */
export function tagsFromHeaders(headers: unknown): string[] {
  const header = (headers as Record<string, unknown> | undefined)?.['x-next-cache-tags'];
  return typeof header === 'string' && header ? header.split(',') : [];
}

/**
 * Surrogate-Key tokens for `tags`: drops invalid tags (counting non-empty ones in `dropped`), dedupes, sorts,
 * and keeps the first `max` keys whose space-joined length is at most `maxBytes`. Tags are not encoded,
 * because the purge sends the same string; the platform hashes the keys.
 */
export function surrogateKeysFor(
  tags: Iterable<string>,
  max: number = resolveSurrogateKeysMax(),
  maxBytes: number = SURROGATE_KEY_MAX_BYTES
): { keys: string[]; truncated: boolean; dropped: number } {
  const unique = new Set<string>();
  let dropped = 0;
  for (const tag of tags) {
    if (!tag) {
      continue;
    }
    // Printable ASCII only: setHeader throws on anything above U+00FF.
    if (tag.length <= MAX_TAG_LENGTH && /^[\x21-\x2b\x2d-\x7e]+$/.test(tag)) {
      unique.add(tag);
    } else {
      dropped++;
    }
  }
  const sorted = [...unique].sort();
  const keys: string[] = [];
  // Keys are ASCII, so a key's length is its byte count.
  let bytes = -1;
  for (const key of sorted) {
    if (keys.length === max || bytes + 1 + key.length > maxBytes) {
      break;
    }
    keys.push(key);
    bytes += 1 + key.length;
  }
  return { keys, truncated: keys.length < sorted.length, dropped };
}

/**
 * Whether Pantheon's Global CDN stores a response with this Cache-Control: a positive s-maxage and
 * none of `private`, `no-store`, `no-cache`. The CDN ignores max-age except on optimized images,
 * which never carry tags (see isStoredImage), so a response with max-age alone is cached only by browsers.
 */
export function isCdnCacheable(cacheControl: string | undefined): boolean {
  if (!cacheControl) {
    return false;
  }
  const value = cacheControl.toLowerCase();
  if (/\b(private|no-store|no-cache)\b/.test(value)) {
    return false;
  }
  const sMaxAge = /\bs-maxage=\s*"?(\d+)/.exec(value);
  return sMaxAge !== null && Number(sMaxAge[1]) > 0;
}

/**
 * An optimized image the CDN stores: `public` with a positive max-age, as Next's image optimizer
 * sends it. Such an image carries no tags, only the build key, so a deploy purges it.
 */
function isStoredImage(pathname: string, cacheControl: string | undefined): boolean {
  if (!isImageOptimizerPath(pathname) || !cacheControl) {
    return false;
  }
  const value = cacheControl.toLowerCase();
  if (!/\bpublic\b/.test(value) || /\b(private|no-store|no-cache)\b/.test(value)) {
    return false;
  }
  const maxAge = /(?:^|[\s,])max-age=\s*"?(\d+)/.exec(value);
  return maxAge !== null && Number(maxAge[1]) > 0;
}

/** The build key for a response at `pathname`: none for `/_next/static/`, whose names change with their content. */
function buildKeyFor(pathname: string): string | null {
  return pathname.includes('/_next/static/') ? null : currentBuildSurrogateKey();
}

/**
 * surrogateKeysFor with room left for `buildKey`, which counts toward CACHE_SURROGATE_KEYS_MAX and
 * SURROGATE_KEY_MAX_BYTES like any other key.
 */
function keysBesideBuildKey(tags: Iterable<string>, buildKey: string | null): ReturnType<typeof surrogateKeysFor> {
  if (!buildKey) {
    return surrogateKeysFor(tags);
  }
  return surrogateKeysFor(
    [...tags].filter((tag) => tag !== buildKey),
    resolveSurrogateKeysMax() - 1,
    SURROGATE_KEY_MAX_BYTES - buildKey.length - 1
  );
}

/** Sets Surrogate-Key to `keys` and `buildKey`, if there are any. */
function sendKeys(
  response: ServerResponse,
  args: unknown[],
  pathname: string,
  keys: string[],
  buildKey: string | null
): void {
  const all = buildKey ? [...keys, buildKey] : keys;
  if (all.length === 0) {
    return;
  }
  // Also in writeHead's own headers, which Node applies after setHeader.
  replaceHeader(response, args, HEADER, all.join(' '));
  countKeys(all.length);
  if (keys.length > 0 && resolvePurgeMode() !== 'paths') {
    rememberSentKeys(keys);
  }
  log.debug(`${pathname}: ${HEADER} with ${all.length} keys`);
}

function headerValue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.join(', ');
  }
  return value === undefined || value === null ? undefined : String(value);
}

/** Cache-Control from writeHead's own headers argument, else from headers already set. */
function cacheControlOf(response: ServerResponse, args: unknown[]): string | undefined {
  return headerOf(response, args, 'cache-control');
}

function pathnameOf(request: IncomingMessage): string {
  const url = request.url ?? '/';
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

/** Next's image optimizer (`<basePath>/_next/image`, with a slash under trailingSlash), which sends x-nextjs-cache but never has tags. */
function isImageOptimizerPath(pathname: string): boolean {
  return pathname.replace(/\/$/, '').endsWith('/_next/image');
}

/**
 * Whether Next served the response through its response cache (a prerendered or ISR page or route handler),
 * which sends x-nextjs-cache. Such a response can carry data tags; a response
 * without x-nextjs-cache never touched the cache.
 */
function fromResponseCache(response: ServerResponse, args: unknown[]): boolean {
  return headerOf(response, args, 'x-nextjs-cache') !== undefined;
}

/** Build output and optimized images: no tags by design, and a new build purges them. */
function hasNoTagsByDesign(pathname: string): boolean {
  return pathname.includes('/_next/static/') || isImageOptimizerPath(pathname);
}

/**
 * The request's captured tags as keys. When the CDN may store the response, they are also remembered
 * for the path, so a request that shares this render gets them. The truncated and dropped counts are
 * kept with them, so in keys mode that request is sent as no-store too.
 */
function capturedKeys(pathname: string, context: RequestTags): CapturedKeys | undefined {
  if (context.tags.size === 0) {
    return undefined;
  }
  const captured = surrogateKeysFor(context.tags);
  context.rememberedSize = context.tags.size;
  if (context.rememberable && pathname.length <= MAX_REMEMBERED_PATH_LENGTH) {
    const state = getState();
    const previous = state.recent.get(pathname);
    if (previous) {
      state.recent.delete(pathname);
      state.recentBytes -= heapEstimate(pathname, previous);
    }
    state.recent.set(pathname, captured);
    state.recentBytes += heapEstimate(pathname, captured);
    // The oldest entries first: a Map iterates in insertion order, and an updated path was moved to the end.
    for (const [oldest, entry] of state.recent) {
      if (state.recentBytes <= RECENT_MAX_BYTES) {
        break;
      }
      state.recent.delete(oldest);
      state.recentBytes -= heapEstimate(oldest, entry);
    }
  }
  return captured;
}

function heapEstimate(pathname: string, captured: CapturedKeys): number {
  let bytes = ENTRY_OVERHEAD_BYTES + pathname.length;
  for (const key of captured.keys) {
    bytes += key.length + KEY_OVERHEAD_BYTES;
  }
  return bytes;
}

/**
 * Replaces a header on the response and in the headers writeHead was called
 * with, if any.
 */
function replaceHeader(response: ServerResponse, args: unknown[], header: string, value: string): void {
  response.setHeader(header, value);
  const lower = header.toLowerCase();
  const headers = args.find((arg) => arg && typeof arg === 'object') as OutgoingHttpHeaders | string[] | undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === lower) {
        headers[i + 1] = value;
      }
    }
  } else if (headers) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === lower) {
        headers[name] = value;
      }
    }
  }
}

function setCacheControl(response: ServerResponse, args: unknown[], value: string): void {
  replaceHeader(response, args, 'Cache-Control', value);
}

/**
 * Keys the app set, with setHeader or in writeHead's own headers: Surrogate-Key (space-separated) and
 * Cache-Tag (comma-separated, Cloudflare's form). Pantheon's CDN takes keys only from Surrogate-Key,
 * so Cache-Tag's tags are added there.
 */
function appSurrogateKeys(response: ServerResponse, args: unknown[]): string[] {
  const surrogateKey = headerOf(response, args, 'surrogate-key')?.split(/\s+/) ?? [];
  const cacheTag = headerOf(response, args, 'cache-tag')?.split(',') ?? [];
  return [...surrogateKey, ...cacheTag.map((tag) => tag.trim())].filter(Boolean);
}

/**
 * Logs a warning about one response as a JSON line with a severity, at most once per path per
 * interval and WARNINGS_PER_INTERVAL times in all, so a busy route does not log on every request.
 * The metrics line still counts every occurrence.
 */
function warnForPath(pathname: string, message: string): void {
  const { warned } = getState();
  const now = Date.now();
  if (now - warned.since >= METRICS_INTERVAL_MS) {
    warned.since = now;
    warned.paths.clear();
  }
  if (warned.paths.has(pathname) || warned.paths.size >= WARNINGS_PER_INTERVAL) {
    return;
  }
  warned.paths.add(pathname);
  console.warn(
    JSON.stringify({ severity: 'WARNING', message: `[SurrogateKeys] ${pathname}: ${message}`, logger: 'SurrogateKeys' })
  );
}

function overrideNoStore(response: ServerResponse, args: unknown[], pathname: string, reason: string): void {
  setCacheControl(response, args, 'private, no-store');
  getState().metrics.noStoreOverrides++;
  warnForPath(pathname, `sent as private, no-store (${reason}), so the CDN keeps no copy it can't purge by key`);
}

function limits(): string {
  return `${resolveSurrogateKeysMax()} keys or ${SURROGATE_KEY_MAX_BYTES} bytes`;
}

function setSurrogateKey(
  request: IncomingMessage,
  response: ServerResponse,
  context: RequestTags,
  args: unknown[],
  status: number
) {
  if (response.headersSent) {
    return;
  }
  const pathname = pathnameOf(request);
  const cacheControl = cacheControlOf(response, args);
  const buildKey = buildKeyFor(pathname);
  if (isStoredImage(pathname, cacheControl)) {
    sendKeys(response, args, pathname, [], buildKey);
    return;
  }
  if (!isCdnCacheable(cacheControl)) {
    return;
  }
  // An error response is not remembered: requests for paths that do not exist would push real pages out.
  context.rememberable = status < 400;
  // A request that shared another request's render recorded no tags itself.
  const captured = capturedKeys(pathname, context) ?? getState().recent.get(pathname);
  // The app's own keys make a response purgeable on any route, like captured
  // tags.
  const appKeys = appSurrogateKeys(response, args);
  // Not from Next's response cache (no x-nextjs-cache), such as a route
  // handler or getServerSideProps page with its own s-maxage: it gets the keys
  // Next would give its URL, rewrite destination and route file. A cached
  // response with no tags recorded here (a shared render, or Next 15 recording
  // tags after the headers) may have data tags, so the URL, rewrite and
  // route-file keys are not added to it.
  const untagged = !captured?.keys.length && !captured?.dropped;
  const derived =
    untagged && !fromResponseCache(response, args) && !hasNoTagsByDesign(pathname)
      ? untaggedResponseTags(request, pathname)
      : [];
  if (derived.length > 0) {
    getState().metrics.pathKeysAdded++;
  }
  if (untagged && appKeys.length === 0 && derived.length === 0) {
    if (isKeysOnlyPurge() && !hasNoTagsByDesign(pathname)) {
      overrideNoStore(response, args, pathname, 'no tags captured');
      return;
    }
    // Paths and both modes: a revalidation reaches it by path, and the next deploy by the build key.
    sendKeys(response, args, pathname, [], buildKey);
    return;
  }
  const merged = keysBesideBuildKey([...appKeys, ...derived, ...(captured?.keys ?? [])], buildKey);
  const keys = merged.keys;
  const truncated = merged.truncated || (captured?.truncated ?? false);
  const dropped = merged.dropped + (captured?.dropped ?? 0);
  if (dropped > 0) {
    if (isKeysOnlyPurge()) {
      overrideNoStore(response, args, pathname, `${dropped} tags not valid as keys`);
      return;
    }
    warnForPath(pathname, `${dropped} tags not valid as ${HEADER} keys were left out`);
  }
  if (truncated) {
    getState().metrics.truncations++;
    if (isKeysOnlyPurge()) {
      overrideNoStore(response, args, pathname, `tags over the ${HEADER} limit of ${limits()}`);
      return;
    }
    warnForPath(pathname, `${HEADER} truncated to ${keys.length} keys (limit ${limits()})`);
  }
  sendKeys(response, args, pathname, keys, buildKey);
}

/** Keys mode: a cacheable response whose Surrogate-Key could not be set must not be stored. */
function failClosed(response: ServerResponse, args: unknown[], pathname: string): void {
  try {
    if (isKeysOnlyPurge() && !response.headersSent && isCdnCacheable(cacheControlOf(response, args))) {
      overrideNoStore(response, args, pathname, 'Surrogate-Key could not be set');
    }
  } catch (error) {
    log.warn('Could not mark the response no-store:', error);
  }
}

function onRequestStart(message: unknown): void {
  if (!isSurrogateKeyCaptureEnabled()) {
    return;
  }
  const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
  const context: RequestTags = { tags: new Set() };
  getState().storage.enterWith(context);
  getState().captured.add(response);

  const writeHead = response.writeHead;
  response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    try {
      setSurrogateKey(request, this, context, args.slice(1), typeof args[0] === 'number' ? args[0] : this.statusCode);
    } catch (error) {
      log.warn('Could not set Surrogate-Key:', error);
      failClosed(this, args.slice(1), pathnameOf(request));
    }
    return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as typeof response.writeHead;

  // Tags recorded after the headers went out (Next 15 calls set() after responding)
  // still help the next request for this path that shares a render.
  response.once('finish', () => {
    if (context.rememberable && context.tags.size !== context.rememberedSize) {
      capturedKeys(pathnameOf(request), context);
    }
  });
}

/** A response header, from writeHead's own headers argument, else from headers already set. */
function headerOf(response: ServerResponse, args: unknown[], name: string): string | undefined {
  const headers = args.find((arg) => arg && typeof arg === 'object') as OutgoingHttpHeaders | string[] | undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name) {
        return headers[i + 1];
      }
    }
  } else if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name) {
        return headerValue(value);
      }
    }
  }
  return headerValue(response.getHeader(name));
}

/**
 * CACHE_STALE_NO_CDN=on: a stale entry Next serves while it regenerates (x-nextjs-cache: STALE)
 * goes out as `public, max-age=0, must-revalidate`, so the CDN never stores a page already
 * known to be stale. Netlify keeps stale pages out of its CDN too. Off by
 * default: keeping stale pages out of the CDN raises origin load for SWR pages.
 */
function keepStaleOutOfCdn(response: ServerResponse, args: unknown[]): void {
  if (
    process.env.CACHE_STALE_NO_CDN !== 'on' ||
    !['GET', 'HEAD'].includes(response.req?.method ?? '') ||
    headerOf(response, args, 'x-nextjs-cache') !== 'STALE' ||
    isImageOptimizerPath(pathnameOf(response.req)) ||
    !isCdnCacheable(headerOf(response, args, 'cache-control'))
  ) {
    return;
  }
  setCacheControl(response, args, 'public, max-age=0, must-revalidate');
  getState().metrics.staleKeptOutOfCdn++;
  log.debug(`${pathnameOf(response.req)}: stale response kept out of the CDN`);
}

/**
 * Boot gap: a response whose request started before the subscriber existed. Its tags weren't
 * captured, so in keys mode it is sent as no-store unless the app's own keys cover it. Any response
 * the CDN may store gets the build key, with the app's keys.
 */
function onUncapturedWriteHead(response: ServerResponse, args: unknown[]): void {
  if (!isSurrogateKeyCaptureEnabled() || getState().captured.has(response) || response.headersSent) {
    return;
  }
  const pathname = response.req ? pathnameOf(response.req) : '?';
  const cacheControl = cacheControlOf(response, args);
  const buildKey = buildKeyFor(pathname);
  if (isStoredImage(pathname, cacheControl)) {
    sendKeys(response, args, pathname, [], buildKey);
    return;
  }
  if (!isCdnCacheable(cacheControl)) {
    return;
  }
  const appKeys = appSurrogateKeys(response, args);
  const { keys, truncated, dropped } = keysBesideBuildKey(appKeys, buildKey);
  const coveredByAppKeys = keys.length > 0 && !truncated && dropped === 0;
  if (isKeysOnlyPurge() && !hasNoTagsByDesign(pathname) && !coveredByAppKeys) {
    overrideNoStore(response, args, pathname, 'request started before capture loaded');
    return;
  }
  // In paths and both modes, keys over the limits are left out rather than the header dropped.
  sendKeys(response, args, pathname, keys, buildKey);
}

/**
 * Wraps writeHead on the responses already in flight. Next's compression saves each
 * response's writeHead when the request starts, so the prototype wrapper never runs for them.
 */
function wrapInFlightResponses(state: CaptureState): void {
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  for (const handle of handles) {
    const response = (handle as { _httpMessage?: unknown } | null)?._httpMessage;
    if (
      !(response instanceof ServerResponse) ||
      response.headersSent ||
      state.captured.has(response) ||
      state.inFlight.has(response)
    ) {
      continue;
    }
    state.inFlight.add(response);
    const writeHead = response.writeHead;
    response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
      try {
        onUncapturedWriteHead(this, args.slice(1));
      } catch (error) {
        log.warn('Could not check a response before its headers:', error);
      }
      return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
    } as ServerResponse['writeHead'];
  }
}

function wrapPrototypeWriteHead(state: CaptureState): void {
  if (state.originalWriteHead) {
    return;
  }
  const original = ServerResponse.prototype.writeHead;
  state.originalWriteHead = original;
  ServerResponse.prototype.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    try {
      onUncapturedWriteHead(this, args.slice(1));
      keepStaleOutOfCdn(this, args.slice(1));
    } catch (error) {
      log.warn('Could not check a response before its headers:', error);
    }
    return (original as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as ServerResponse['writeHead'];
}

/**
 * Subscribes to the request-start channel once per process. The switch is checked per
 * request, so a module preloaded before CACHE_SURROGATE_KEYS is set still
 * captures requests that start after the switch is set.
 */
export function installSurrogateKeyCapture(): void {
  const state = getState();
  if (!state.subscriber) {
    state.subscriber = onRequestStart;
    diagnosticsChannel.subscribe(CHANNEL, onRequestStart);
  }
  wrapPrototypeWriteHead(state);
  try {
    wrapInFlightResponses(state);
  } catch (error) {
    log.warn('Could not check the responses in flight:', error);
  }
  if (!state.metricsTimer) {
    state.metricsTimer = setInterval(flushSurrogateKeyMetrics, METRICS_INTERVAL_MS);
    state.metricsTimer.unref();
  }
}

/** For tests: removes the subscriber and the prototype wrapper, and forgets remembered tags. */
export function uninstallSurrogateKeyCapture(): void {
  const state = getState();
  if (state.subscriber) {
    diagnosticsChannel.unsubscribe(CHANNEL, state.subscriber);
    state.subscriber = null;
  }
  if (state.originalWriteHead) {
    ServerResponse.prototype.writeHead = state.originalWriteHead;
    state.originalWriteHead = null;
  }
  if (state.metricsTimer) {
    clearInterval(state.metricsTimer);
    state.metricsTimer = null;
  }
  state.recent.clear();
  state.recentBytes = 0;
  state.sent.clear();
  state.sentBytes = 0;
  state.metrics = emptyMetrics();
  state.warned = { since: 0, paths: new Set() };
  state.warnedNoRequestMeta = false;
}

installSurrogateKeyCapture();
