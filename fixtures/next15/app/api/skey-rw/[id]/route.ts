// A dynamic route handler reached through rewrites (next.config and
// middleware). It has no cache entry, so no tags.
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response('rw', { headers: { 'Cache-Control': 's-maxage=60' } });
}
