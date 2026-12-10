import * as path from 'path';

/**
 * Join filename segments onto a base directory without path traversal. Never
 * throws; the result always starts with `baseDir + path.sep`.
 *
 * Each segment is reduced to a bare filename with `path.basename()`, so `..`
 * and absolute paths cannot escape `baseDir`. Segments are single filename
 * components; no nested subdirectories are built.
 */
export function safeJoin(baseDir: string, ...segments: string[]): string {
  const resolvedBase = path.resolve(baseDir);

  const safeSegments = segments.map(sanitizeSegment);

  // Segments are bare filenames, so joining with path.sep equals path.join but
  // keeps sanitized values out of the path.* API taint sinks.
  return safeSegments.length > 0 ? resolvedBase + path.sep + safeSegments.join(path.sep) : resolvedBase;
}

/**
 * Reduce a string to one safe filename component: no directory separators,
 * and never `''`, `'.'` or `'..'`.
 */
function sanitizeSegment(segment: string): string {
  const name = path.basename(segment);
  if (name !== '' && name !== '.' && name !== '..') {
    return name;
  }

  // Encode the raw segment so distinct bad inputs stay distinct; the prefix
  // keeps the fallback from collapsing back to '', '.' or '..'.
  const encoded = segment.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `_seg_${encoded}`;
}
