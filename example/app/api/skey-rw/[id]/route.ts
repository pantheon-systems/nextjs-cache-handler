// A dynamic route handler reached through rewrites (next.config and
// middleware). A route handler with no cache entry has no tags.
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response('rw', { headers: { 'Cache-Control': 's-maxage=60' } });
}
