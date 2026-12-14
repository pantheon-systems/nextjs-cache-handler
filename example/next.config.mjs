import path from "path";
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // logging: {
  //   fetches: {
  //     fullUrl: true,
  //     hmrRefreshes: true,
  //   },
  // },
  cacheHandler: path.resolve(__dirname, './cache-handler.mjs'),
  cacheMaxMemorySize: 0, // disable default in-memory caching
  // Rewrites for the Surrogate-Key integration tests. They check which
  // path's keys a rewritten response gets.
  async rewrites() {
    return [
      { source: '/skey-alias/rw', destination: '/api/skey-rw/7' },
      { source: '/skey-alias/ssr', destination: '/skey-ssr' },
      { source: '/skey-alias/isr', destination: '/skey/isr' },
    ];
  },
};

export default nextConfig;
