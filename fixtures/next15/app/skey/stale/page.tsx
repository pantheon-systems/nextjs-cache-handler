// Surrogate-Key integration tests. This page goes stale after one second
// (CACHE_STALE_NO_CDN).
export const revalidate = 1;

export default function SkeyStalePage() {
  return <p>stale {new Date().toISOString()}</p>;
}
