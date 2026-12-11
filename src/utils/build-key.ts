import { createHash } from 'crypto';
import { isSurrogateKeysSwitchOn } from '../edge/purge-mode.js';
import type { BuildMeta } from '../stores/types.js';
import { getCacheGenerationId } from './build-detection.js';

/** Starts every build key, so it can't be mistaken for a Next.js tag (`_N_T_`) or an app's own key. */
export const BUILD_KEY_PREFIX = '_NCH_BUILD_';

/**
 * The Surrogate-Key every CDN-cacheable response of a build carries, so the
 * next deploy can purge that build's responses by key instead of the whole
 * site. A hash of the generation ID (build ID plus deployment ID), so the key
 * is valid whatever characters the IDs hold, and has no `/`. Null for a
 * fallback generation, which is unique to its process: no purge could name
 * every process's key.
 */
export function buildSurrogateKey(generation: string): string | null {
  if (!generation || generation.startsWith('fallback-')) {
    return null;
  }
  return BUILD_KEY_PREFIX + createHash('sha256').update(generation).digest('hex').slice(0, 16);
}

let current: string | null | undefined;

/** The running build's key, read once per process. */
export function currentBuildSurrogateKey(): string | null {
  if (current === undefined) {
    current = buildSurrogateKey(getCacheGenerationId());
  }
  return current;
}

/**
 * `buildKey` for the build metadata: the key `generation`'s responses carry,
 * when Surrogate-Key capture is on. Read when the build is recorded.
 */
export function currentBuildKeyMeta(generation: string): Pick<BuildMeta, 'buildKey'> {
  const key = isSurrogateKeysSwitchOn() ? buildSurrogateKey(generation) : null;
  return key ? { buildKey: key } : {};
}

/** @internal Test hook: the next call reads the generation again. */
export function resetBuildSurrogateKeyForTests(): void {
  current = undefined;
}
