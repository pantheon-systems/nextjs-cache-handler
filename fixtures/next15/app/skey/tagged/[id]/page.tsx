// Surrogate-Key integration tests. This on-demand ISR page has a tag the app
// sets, so revalidateTag() purges the page.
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
