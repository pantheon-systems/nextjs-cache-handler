/**
 * Wall-clock time in milliseconds, read from `performance` instead of `Date`.
 *
 * Next.js calls 'use cache' handler methods inside a prerender, for example
 * when it regenerates a route handler after a revalidation. Since Next.js 16.5,
 * reading `Date.now()` or `new Date()` there counts as sync IO and aborts the
 * render. Next.js's own default 'use cache' handler reads time this way.
 */
export function currentTimeMs(): number {
  return Math.round(performance.timeOrigin + performance.now());
}
