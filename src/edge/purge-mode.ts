import { createLogger } from '../utils/logger.js';

const log = createLogger('PurgeMode');

/**
 * What a revalidation purges at the CDN, from CACHE_PURGE_MODE.
 *
 * - `keys` (default): each tag as a key only. Needs Surrogate-Key capture (on unless CACHE_SURROGATE_KEYS=off),
 *   so cached responses carry their tags.
 * - `paths`: the URLs of the pages the revalidated tags affect, and each tag as a key. The default when
 *   CACHE_SURROGATE_KEYS=off.
 * - `both`: the same purges as `paths`. Kept separate so the two can be compared.
 */
export type PurgeMode = 'paths' | 'both' | 'keys';

export const DEFAULT_PURGE_MODE: PurgeMode = 'keys';
/** The default when Surrogate-Key capture is off: without keys on responses, a purge has to go by path. */
export const DEFAULT_PURGE_MODE_WITHOUT_KEYS: PurgeMode = 'paths';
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
 * Whether responses get a Surrogate-Key header with their cache tags: on unless
 * CACHE_SURROGATE_KEYS=off. Defined here rather than in the surrogate-keys
 * module, because the surrogate-keys module imports this module.
 */
export function isSurrogateKeysSwitchOn(raw: string | undefined = process.env.CACHE_SURROGATE_KEYS): boolean {
  return (raw ?? '').trim().toLowerCase() !== 'off';
}

/**
 * The purge mode in effect. Unset or unknown gives `keys`, or `paths` when
 * surrogate keys are off. `keys` set explicitly gives `both` when surrogate
 * keys are off: without surrogate keys no response carries its tags, so a key
 * purge would remove nothing.
 */
export function resolvePurgeMode(
  raw: string | undefined = process.env.CACHE_PURGE_MODE,
  surrogateKeysOn: boolean = isSurrogateKeysSwitchOn()
): PurgeMode {
  const value = (raw ?? '').trim().toLowerCase();
  const fallback = surrogateKeysOn ? DEFAULT_PURGE_MODE : DEFAULT_PURGE_MODE_WITHOUT_KEYS;
  if (value === '') {
    return fallback;
  }
  if (!(MODES as readonly string[]).includes(value)) {
    warnOnce(
      `unknown:${value}`,
      `CACHE_PURGE_MODE=${JSON.stringify(raw)} is not one of ${MODES.join(', ')}; using ${fallback}`
    );
    return fallback;
  }
  if (value === 'keys' && !surrogateKeysOn) {
    warnOnce(
      'keys-without-surrogate-keys',
      'CACHE_PURGE_MODE=keys needs Surrogate-Key capture, which CACHE_SURROGATE_KEYS=off turns off: no cached ' +
        'response would carry its tags for a key purge to match; using both'
    );
    return 'both';
  }
  return value as PurgeMode;
}

/**
 * What a new build purges at the CDN, from CACHE_DEPLOY_PURGE.
 *
 * - `key` (default): the previous build's key (see build-key.ts), when the
 *   previous build recorded one. Otherwise the whole site.
 * - `full`: the whole site, as before build keys.
 */
export type DeployPurge = 'key' | 'full';

const DEPLOY_PURGES: readonly DeployPurge[] = ['key', 'full'];

/** The deploy purge in effect. Unset or unknown gives `key`. */
export function resolveDeployPurge(raw: string | undefined = process.env.CACHE_DEPLOY_PURGE): DeployPurge {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') {
    return 'key';
  }
  if (!(DEPLOY_PURGES as readonly string[]).includes(value)) {
    warnOnce(
      `unknown-deploy:${value}`,
      `CACHE_DEPLOY_PURGE=${JSON.stringify(raw)} is not one of ${DEPLOY_PURGES.join(', ')}; using key`
    );
    return 'key';
  }
  return value as DeployPurge;
}

/** @internal Test hook. */
export function resetPurgeModeWarningsForTests(): void {
  warned.clear();
}
