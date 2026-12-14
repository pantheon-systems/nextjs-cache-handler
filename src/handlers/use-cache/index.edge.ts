// Edge-safe variant of the `./use-cache` subpath entry, resolved through the
// `edge-light` / `worker` export conditions (see package.json `exports`).
// Mirrors ./index.ts but takes the no-op factory from the edge-safe root, so
// nothing here pulls in `fs` or `@google-cloud/storage`.

export { createUseCacheHandler, getUseCacheStats } from '../../index.edge.js';

export type {
  UseCacheEntry,
  UseCacheHandler,
  UseCacheHandlerConfig,
  SerializedUseCacheEntry,
  UseCacheStats,
  UseCacheEntryInfo,
} from '../../index.edge.js';
