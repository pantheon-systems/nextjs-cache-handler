import type { NextApiRequest, NextApiResponse } from 'next';

// A Pages Router API route that sets its own shared-cache lifetime. The route
// has no cache entry, so the route has no tags.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 's-maxage=60');
  res.status(200).json({ at: Date.now() });
}
