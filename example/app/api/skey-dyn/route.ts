// A dynamic route handler that sets its own shared-cache lifetime.
// A route handler with no cache entry has no tags.
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response('dyn', { headers: { 'Cache-Control': 's-maxage=60' } });
}
