// A page for the Surrogate-Key integration tests. A tag with a space can't be
// a key, so keys mode must not let the CDN store the page.
import { unstable_cache } from 'next/cache';

export const revalidate = 60;

const getPosts = unstable_cache(async () => new Date().toISOString(), ['skey-bad-tag'], { tags: ['skey bad tag'] });

export default async function SkeyBadTagPage() {
  return <p>badtag {await getPosts()}</p>;
}
