import type { NextApiRequest, NextApiResponse } from 'next';

// A Pages Router API route with its own shared-cache lifetime: no cache entry, so no tags.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 's-maxage=60');
  res.status(200).json({ at: Date.now() });
}
