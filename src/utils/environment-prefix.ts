/**
 * Returns a GCS object key prefix based on the Pantheon environment.
 *
 * - `live` (production) returns "" because production has its own bucket.
 * - Any other value (multidev) returns "environments/{env}/".
 * - Unset (local dev or non-Pantheon) returns "".
 */
export function getEnvironmentPrefix(): string {
  const env = process.env.PANTHEON_ENVIRONMENT;

  if (!env || env === 'live') {
    return '';
  }

  return `environments/${env}/`;
}
