import { createLogger } from '../utils/logger.js';

const log = createLogger('PurgeMode');

/**
 * What a revalidation purges at the CDN, from CACHE_PURGE_MODE.
 *
 * - `paths` (default): the URLs of the pages the revalidated tags affect, and each tag as a key.
 * - `both`: the same purges as `paths`. Kept separate so the two can be compared while `keys` rolls out.
 * - `keys`: each tag as a key only. Needs CACHE_SURROGATE_KEYS=on, so cached responses carry their tags.
 */
export type PurgeMode = 'paths' | 'both' | 'keys';

export const DEFAULT_PURGE_MODE: PurgeMode = 'paths';
const MODES: readonly PurgeMode[] = ['paths', 'both', 'keys'];

/** Settings already warned about, so a value read on every request is warned about once per process. */
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (!warned.has(key)) {
    warned.add(key);
    log.warn(message);
  }
}

/**
 * The purge mode in effect. An unknown value gives the default. `keys` gives `both` unless surrogate keys
 * are on: without them no response carries its tags, so a key purge would remove nothing.
 *
 * `surrogateKeysOn` defaults to the CACHE_SURROGATE_KEYS switch that isSurrogateKeyCaptureEnabled reads.
 * It is read here rather than imported, because the surrogate-keys module imports this one.
 */
export function resolvePurgeMode(
  raw: string | undefined = process.env.CACHE_PURGE_MODE,
  surrogateKeysOn: boolean = process.env.CACHE_SURROGATE_KEYS === 'on'
): PurgeMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') {
    return DEFAULT_PURGE_MODE;
  }
  if (!(MODES as readonly string[]).includes(value)) {
    warnOnce(
      `unknown:${value}`,
      `CACHE_PURGE_MODE=${JSON.stringify(raw)} is not one of ${MODES.join(', ')}; using ${DEFAULT_PURGE_MODE}`
    );
    return DEFAULT_PURGE_MODE;
  }
  if (value === 'keys' && !surrogateKeysOn) {
    warnOnce(
      'keys-without-surrogate-keys',
      'CACHE_PURGE_MODE=keys needs CACHE_SURROGATE_KEYS=on, or no cached response carries its tags for a ' +
        'key purge to match; using both'
    );
    return 'both';
  }
  return value as PurgeMode;
}

/** @internal Test hook. */
export function resetPurgeModeWarningsForTests(): void {
  warned.clear();
}
