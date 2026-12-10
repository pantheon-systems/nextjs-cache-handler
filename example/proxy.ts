import { NextResponse, type NextRequest } from 'next/server';

// Proxy (middleware) rewrites for the Surrogate-Key integration tests. They
// show which path's keys a rewritten response gets.
const DESTINATIONS: Record<string, string> = {
  '/skey-mw/rw': '/api/skey-rw/7',
  '/skey-mw/ssr': '/skey-ssr',
  '/skey-mw/isr': '/skey/isr',
};

export function proxy(request: NextRequest) {
  const url = request.nextUrl.clone();
  url.pathname = DESTINATIONS[request.nextUrl.pathname] ?? request.nextUrl.pathname;
  return NextResponse.rewrite(url);
}

export const config = { matcher: ['/skey-mw/:path*'] };
