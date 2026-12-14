// A dynamic route handler that sets its own shared-cache lifetime. It has no
// cache entry, so no tags.
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response('dyn', { headers: { 'Cache-Control': 's-maxage=60' } });
}
