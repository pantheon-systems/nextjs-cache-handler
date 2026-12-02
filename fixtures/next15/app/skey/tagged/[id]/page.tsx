// Surrogate-Key integration tests: an on-demand ISR page with a tag the app sets, as revalidateTag() purges it.
import { unstable_cache } from 'next/cache';

export const revalidate = 60;

export function generateStaticParams() {
  return [];
}

const getPosts = unstable_cache(async () => new Date().toISOString(), ['skey-posts'], { tags: ['skey-posts'] });

export default async function SkeyTaggedPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <p>tagged {id} {await getPosts()}</p>;
}
