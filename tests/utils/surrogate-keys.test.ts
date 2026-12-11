import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  installSurrogateKeyCapture,
  uninstallSurrogateKeyCapture,
  recordResponseTags,
  isCdnCacheable,
  surrogateKeysFor,
  resolveSurrogateKeysMax,
  isRecordingResponseTags,
  DEFAULT_SURROGATE_KEYS_MAX,
  SURROGATE_KEYS_CEILING,
  SURROGATE_KEY_MAX_BYTES,
  tagsFromHeaders,
  pagesRouterTags,
  pathTags,
  routeFileTags,
  sentKeysSizeForTests,
  getSurrogateKeyMetrics,
  flushSurrogateKeyMetrics,
  lastSentWithKey,
  rememberSentKeys,
} from '../../src/utils/surrogate-keys.js';
import { resetPurgeModeWarningsForTests } from '../../src/edge/purge-mode.js';
import { resetSiteUrlConfigForTests } from '../../src/utils/site-urls.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileCacheHandler } from '../../src/handlers/file.js';
import { UseCacheFileHandler } from '../../src/handlers/use-cache/file.js';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withServer(handler: Handler, run: (base: string) => Promise<void>): Promise<void> {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function surrogateKey(url: string, init?: RequestInit): Promise<string | null> {
  const response = await fetch(url, init);
  await response.text();
  return response.headers.get('surrogate-key');
}

/** Status, headers as sent (without Date) and body. */
function rawResponse(url: string): Promise<{ status: number; headers: string[]; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          const headers: string[] = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            if (res.rawHeaders[i].toLowerCase() !== 'date') {
              headers.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
            }
          }
          resolve({ status: res.statusCode ?? 0, headers, body });
        });
      })
      .on('error', reject);
  });
}

describe('surrogate-keys helpers', () => {
  it('treats a Cache-Control value as CDN-cacheable only with a positive s-maxage', () => {
    expect(isCdnCacheable('s-maxage=60, stale-while-revalidate=31535940')).toBe(true);
    expect(isCdnCacheable('public, max-age=300, s-maxage=60')).toBe(true);
    expect(isCdnCacheable('s-maxage="60"')).toBe(true);
    // Pantheon's CDN does not store a response with max-age alone.
    expect(isCdnCacheable('public, max-age=300')).toBe(false);
    expect(isCdnCacheable('max-age=300')).toBe(false);
    expect(isCdnCacheable('public, s-maxage=0, max-age=300')).toBe(false);
    expect(isCdnCacheable('max-age=0, stale-while-revalidate=60')).toBe(false);
    expect(isCdnCacheable('private, no-cache, no-store, max-age=0, must-revalidate')).toBe(false);
    expect(isCdnCacheable('s-maxage=0')).toBe(false);
    expect(isCdnCacheable(undefined)).toBe(false);
  });

  it('drops invalid tags, dedupes and sorts', () => {
    const tags = [
      'posts',
      '_N_T_/blog',
      'caf\u00e9',
      '\u65e5\u672c',
      'a b',
      'a,b',
      'a\tb',
      'a\u0001b',
      'a\u007fb',
      '',
      'x'.repeat(257),
      'posts',
    ];
    expect(surrogateKeysFor(tags)).toEqual({ keys: ['_N_T_/blog', 'posts'], truncated: false, dropped: 8 });
    expect(surrogateKeysFor(['x'.repeat(256)]).keys).toEqual(['x'.repeat(256)]);
  });

  it('passes tags through unencoded', () => {
    const tags = ['_N_T_/caf%C3%A9', 'k:b', '_N_T_/a%2Fb'];
    expect(surrogateKeysFor(tags).keys).toEqual(['_N_T_/a%2Fb', '_N_T_/caf%C3%A9', 'k:b']);
  });

  it('caps the keys and reports truncation', () => {
    expect(surrogateKeysFor(['c', 'a', 'b'], 2)).toEqual({ keys: ['a', 'b'], truncated: true, dropped: 0 });
    expect(surrogateKeysFor(['a', 'b'], 2)).toEqual({ keys: ['a', 'b'], truncated: false, dropped: 0 });
  });

  it('caps the joined keys by bytes and reports truncation', () => {
    const tags = ['cccc', 'aaaa', 'bbbb'];
    expect(surrogateKeysFor(tags, 10, 14)).toEqual({ keys: ['aaaa', 'bbbb', 'cccc'], truncated: false, dropped: 0 });
    expect(surrogateKeysFor(tags, 10, 13)).toEqual({ keys: ['aaaa', 'bbbb'], truncated: true, dropped: 0 });
  });

  it('keeps the joined keys within SURROGATE_KEY_MAX_BYTES by default', () => {
    // 300 keys of 40 characters: under the count cap, over the byte cap.
    const tags = Array.from({ length: 300 }, (_, i) => `t${String(i).padStart(3, '0')}`.padEnd(40, 'x'));
    const { keys, truncated } = surrogateKeysFor(tags);
    expect(truncated).toBe(true);
    expect(keys).toHaveLength(195);
    expect(keys.join(' ').length).toBeLessThanOrEqual(SURROGATE_KEY_MAX_BYTES);
    expect(SURROGATE_KEY_MAX_BYTES).toBeLessThanOrEqual(8175);
  });

  it('reads the cap from CACHE_SURROGATE_KEYS_MAX', () => {
    expect(resolveSurrogateKeysMax(undefined)).toBe(DEFAULT_SURROGATE_KEYS_MAX);
    expect(resolveSurrogateKeysMax('')).toBe(DEFAULT_SURROGATE_KEYS_MAX);
    expect(resolveSurrogateKeysMax('abc')).toBe(DEFAULT_SURROGATE_KEYS_MAX);
    expect(resolveSurrogateKeysMax('50')).toBe(50);
    expect(resolveSurrogateKeysMax('0')).toBe(1);
  });
  it('limits CACHE_SURROGATE_KEYS_MAX to the most keys that reach the CDN on Pantheon', () => {
    expect(DEFAULT_SURROGATE_KEYS_MAX).toBe(380);
    expect(resolveSurrogateKeysMax('385')).toBe(SURROGATE_KEYS_CEILING);
    expect(resolveSurrogateKeysMax('700')).toBe(SURROGATE_KEYS_CEILING);
    // The platform adds up to 4 keys; at most 389 hashed keys reach the CDN.
    expect(SURROGATE_KEYS_CEILING + 4).toBeLessThanOrEqual(389);
  });

  it('reads tags from x-next-cache-tags', () => {
    expect(tagsFromHeaders({ 'x-next-cache-tags': '_N_T_/layout,_N_T_/blog,posts' })).toEqual([
      '_N_T_/layout',
      '_N_T_/blog',
      'posts',
    ]);
    expect(tagsFromHeaders(undefined)).toEqual([]);
  });

  it('spells Pages Router tags as Next 16 spells implicit tags', () => {
    expect(pagesRouterTags('/contact')).toEqual(['_N_T_/contact']);
    expect(pagesRouterTags('/contact/')).toEqual(['_N_T_/contact']);
    expect(pagesRouterTags('/')).toEqual(['_N_T_/', '_N_T_/index']);
    expect(pagesRouterTags('/index')).toEqual(['_N_T_/', '_N_T_/index']);
    // Only runs outside printable ASCII are encoded, so an encoded path is not encoded again.
    expect(pagesRouterTags('/café')).toEqual(['_N_T_/caf%C3%A9']);
    expect(pagesRouterTags('/caf%C3%A9')).toEqual(['_N_T_/caf%C3%A9']);
  });

  it('derives the path and layout tags Next gives an App Router response for its URL', () => {
    expect(pathTags('/api/x')).toEqual([
      '_N_T_/layout',
      '_N_T_/api/layout',
      '_N_T_/api/x/layout',
      '_N_T_/api/x',
      '_N_T_/api/x/page',
    ]);
    expect(pathTags('/api/x/')).toEqual(pathTags('/api/x'));
    expect(pathTags('/a')).toEqual(['_N_T_/layout', '_N_T_/a/layout', '_N_T_/a', '_N_T_/a/page']);
    // revalidatePath('/', 'page') sends `_N_T_/page`.
    expect(pathTags('/')).toEqual(['_N_T_/layout', '_N_T_/', '_N_T_/index', '_N_T_/page']);
    expect(pathTags('')).toEqual(pathTags('/'));
    // Spelled as revalidatePath spells them: only runs outside printable ASCII are encoded.
    expect(pathTags('/café/menu')).toEqual([
      '_N_T_/layout',
      '_N_T_/caf%C3%A9/layout',
      '_N_T_/caf%C3%A9/menu/layout',
      '_N_T_/caf%C3%A9/menu',
      '_N_T_/caf%C3%A9/menu/page',
    ]);
    expect(pathTags('/caf%C3%A9/menu')).toEqual(pathTags('/café/menu'));
  });

  it('derives the tags Next gives an App Router route file', () => {
    expect(routeFileTags('/blog/[slug]/page')).toEqual([
      '_N_T_/layout',
      '_N_T_/blog/layout',
      '_N_T_/blog/[slug]/layout',
      '_N_T_/blog/[slug]/page',
    ]);
    expect(routeFileTags('/api/products/[id]/route')).toEqual([
      '_N_T_/layout',
      '_N_T_/api/layout',
      '_N_T_/api/products/layout',
      '_N_T_/api/products/[id]/layout',
      '_N_T_/api/products/[id]/route',
    ]);
    expect(routeFileTags('/page')).toEqual(['_N_T_/layout', '_N_T_/page']);
    // Route groups stay in the file's path, as Next keeps them.
    expect(routeFileTags('/(shop)/cart/page')).toEqual([
      '_N_T_/layout',
      '_N_T_/(shop)/layout',
      '_N_T_/(shop)/cart/layout',
      '_N_T_/(shop)/cart/page',
    ]);
    // Pages Router pages and API routes have no implicit tags in Next.
    expect(routeFileTags('/blog/[slug]')).toEqual([]);
    expect(routeFileTags('/api/hello')).toEqual([]);
    expect(routeFileTags('')).toEqual([]);
  });

  it('ignores tags recorded outside a request', () => {
    expect(() => recordResponseTags(['outside'])).not.toThrow();
  });
});

describe('surrogate-keys capture', () => {
  const ENV = ['CACHE_SURROGATE_KEYS', 'CACHE_SURROGATE_KEYS_MAX', 'CACHE_PURGE_MODE', 'CACHE_STALE_NO_CDN'];
  const previous = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

  beforeEach(() => {
    uninstallSurrogateKeyCapture();
    process.env.CACHE_SURROGATE_KEYS = 'on';
    // Written for paths mode, the default before keys. Keys mode is set where a test needs it.
    process.env.CACHE_PURGE_MODE = 'paths';
    installSurrogateKeyCapture();
  });

  afterEach(() => {
    uninstallSurrogateKeyCapture();
    for (const name of ENV) {
      if (previous[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[name];
      }
    }
  });

  it('is on unless CACHE_SURROGATE_KEYS=off', async () => {
    for (const [value, expected] of [
      [undefined, 'posts'],
      ['on', 'posts'],
      ['experimental', 'posts'],
      ['off', null],
      [' OFF ', null],
    ] as const) {
      if (value === undefined) {
        delete process.env.CACHE_SURROGATE_KEYS;
      } else {
        process.env.CACHE_SURROGATE_KEYS = value;
      }
      await withServer(
        (_req, res) => {
          recordResponseTags(['posts']);
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          expect(await surrogateKey(`${base}/a`)).toBe(expected);
        }
      );
    }
  });

  it('sends every response exactly as without the module when the switches are off', async () => {
    const handler: Handler = (req, res) => {
      recordResponseTags(['posts']);
      res.setHeader('x-nextjs-cache', 'STALE');
      if (req.url === '/explicit') {
        res.writeHead(200, { 'Cache-Control': 's-maxage=60, stale-while-revalidate=300' });
      } else {
        res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
      }
      res.end('ok');
    };
    const responses = async () => {
      const all: Awaited<ReturnType<typeof rawResponse>>[] = [];
      await withServer(handler, async (base) => {
        all.push(await rawResponse(`${base}/implicit`), await rawResponse(`${base}/explicit`));
      });
      return all;
    };

    uninstallSurrogateKeyCapture();
    ENV.forEach((name) => delete process.env[name]);
    process.env.CACHE_SURROGATE_KEYS = 'off';
    const withoutModule = await responses();
    expect(withoutModule[0].headers).toContain('Cache-Control: s-maxage=60, stale-while-revalidate=300');

    installSurrogateKeyCapture();
    expect(await responses()).toEqual(withoutModule);
  });

  it('starts capturing when the switch is turned on after install', async () => {
    uninstallSurrogateKeyCapture();
    process.env.CACHE_SURROGATE_KEYS = 'off';
    installSurrogateKeyCapture();
    process.env.CACHE_SURROGATE_KEYS = 'on';

    await withServer(
      (_req, res) => {
        recordResponseTags(['posts']);
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/a`)).toBe('posts');
      }
    );
  });

  it('gives 40 concurrent requests exactly their own tags', async () => {
    await withServer(
      async (req, res) => {
        const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id');
        // Tags recorded across awaits, interleaved with the other requests.
        await delay(Math.random() * 20);
        recordResponseTags([`_N_T_/page-${id}`]);
        await delay(Math.random() * 20);
        recordResponseTags([`tag-${id}`]);
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      },
      async (base) => {
        const ids = Array.from({ length: 40 }, (_, i) => i);
        const keys = await Promise.all(ids.map((id) => surrogateKey(`${base}/p?id=${id}`)));
        keys.forEach((key, id) => expect(key).toBe(`_N_T_/page-${id} tag-${id}`));
      }
    );
  });

  it('sets the header on an implicit writeHead (res.end only) and when Cache-Control is passed to writeHead', async () => {
    await withServer(
      (req, res) => {
        recordResponseTags(['posts']);
        if (req.url === '/explicit') {
          res.writeHead(200, { 'Cache-Control': 's-maxage=60' });
        } else {
          res.setHeader('Cache-Control', 's-maxage=60');
        }
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/implicit`)).toBe('posts');
        expect(await surrogateKey(`${base}/explicit`)).toBe('posts');
      }
    );
  });

  it('does not set the header on responses the CDN cannot cache', async () => {
    await withServer(
      (_req, res) => {
        recordResponseTags(['posts']);
        res.setHeader('Cache-Control', 'private, no-cache, no-store, max-age=0, must-revalidate');
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/dynamic`)).toBeNull();
      }
    );
  });

  it('keeps a Surrogate-Key the app set and adds the recorded tags', async () => {
    await withServer(
      (_req, res) => {
        recordResponseTags(['posts']);
        res.setHeader('Surrogate-Key', 'app-key');
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/a`)).toBe('app-key posts');
      }
    );
  });

  it('adds the recorded tags to a Surrogate-Key the app passed to writeHead', async () => {
    await withServer(
      (req, res) => {
        recordResponseTags(['posts']);
        if (req.url === '/object') {
          res.writeHead(200, { 'Cache-Control': 's-maxage=60', 'Surrogate-Key': 'app-key' });
        } else {
          res.writeHead(200, ['Cache-Control', 's-maxage=60', 'Surrogate-Key', 'app-key']);
        }
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/object`)).toBe('app-key posts');
        expect(await surrogateKey(`${base}/array`)).toBe('app-key posts');
      }
    );
  });

  it('adds the tags of a Cache-Tag the app set to Surrogate-Key', async () => {
    await withServer(
      (req, res) => {
        recordResponseTags(['posts']);
        if (req.url === '/write-head') {
          res.writeHead(200, { 'Cache-Control': 's-maxage=60', 'Cache-Tag': 'product-7, products' });
        } else {
          res.setHeader('Cache-Control', 's-maxage=60');
          res.setHeader('Surrogate-Key', 'app-key');
          res.setHeader('Cache-Tag', 'product-7,products');
        }
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/set-header`)).toBe('app-key posts product-7 products');
        expect(await surrogateKey(`${base}/write-head`)).toBe('posts product-7 products');
      }
    );
  });

  it('records the other lists when one list cannot be read, and never throws', async () => {
    const broken = {
      [Symbol.iterator](): Iterator<string> {
        throw new Error('broken entry');
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withServer(
        (_req, res) => {
          expect(() => recordResponseTags(broken, ['posts'])).not.toThrow();
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          expect(await surrogateKey(`${base}/a`)).toBe('posts');
        }
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('reports whether a request is being captured', async () => {
    expect(isRecordingResponseTags()).toBe(false);
    let inside = false;
    await withServer(
      (_req, res) => {
        inside = isRecordingResponseTags();
        res.end('ok');
      },
      async (base) => {
        await fetch(`${base}/a`).then((r) => r.text());
      }
    );
    expect(inside).toBe(true);
  });

  it('gives a request that shared another render the tags last seen for its path', async () => {
    await withServer(
      (req, res) => {
        // Only the first request for the path renders; the others record nothing.
        if (req.headers['x-render'] === '1') {
          recordResponseTags(['_N_T_/shared', 'posts']);
        }
        // Served through Next's response cache, as a shared render is.
        res.setHeader('x-nextjs-cache', 'HIT');
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      },
      async (base) => {
        expect(await surrogateKey(`${base}/shared?a=1`, { headers: { 'x-render': '1' } })).toBe('_N_T_/shared posts');
        expect(await surrogateKey(`${base}/shared?b=2`)).toBe('_N_T_/shared posts');
        expect(await surrogateKey(`${base}/other`)).toBeNull();
      }
    );
  });

  it('remembers keys within a 4 MB heap budget, dropping the oldest paths first', async () => {
    const state = () => (globalThis as any)[Symbol.for('@pantheon-systems/nextjs-cache-handler/surrogate-keys')];
    await withServer(
      (req, res) => {
        if (req.headers['x-render'] === '1') {
          // 380 keys of 20 characters: about 26 KB of heap by the handler's estimate.
          recordResponseTags(Array.from({ length: 380 }, (_, i) => `${req.url}-${i}`.padEnd(20, 'k')));
        }
        // Served through Next's response cache, as a shared render is.
        res.setHeader('x-nextjs-cache', 'HIT');
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      },
      async (base) => {
        await surrogateKey(`${base}/p0`, { headers: { 'x-render': '1' } });
        const one = state().recentBytes;
        await surrogateKey(`${base}/p0`, { headers: { 'x-render': '1' } });
        expect(state().recentBytes).toBe(one);
        for (let i = 1; i < 200; i++) {
          await surrogateKey(`${base}/p${i}`, { headers: { 'x-render': '1' } });
        }
        expect(state().recentBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
        expect(state().recent.size).toBe(Math.floor((4 * 1024 * 1024) / one));
        expect(await surrogateKey(`${base}/p0`)).toBeNull();
        expect((await surrogateKey(`${base}/p199`))?.split(' ')).toHaveLength(380);
      }
    );
  });

  describe('keys remembered as sent, for purges of revalidations learned from other processes', () => {
    afterEach(() => resetPurgeModeWarningsForTests());

    const send = (tags: string[], cacheControl = 's-maxage=60') =>
      withServer(
        (_req, res) => {
          recordResponseTags(tags);
          res.setHeader('Cache-Control', cacheControl);
          res.end('ok');
        },
        async (base) => {
          await surrogateKey(`${base}/a`);
        }
      );

    it.each(['both', 'keys'])('remembers when each key was last sent in %s mode', async (mode) => {
      process.env.CACHE_PURGE_MODE = mode;
      const before = Date.now();

      await send(['posts', 'menu']);

      expect(lastSentWithKey('posts')).toBeGreaterThanOrEqual(before);
      expect(lastSentWithKey('menu')).toBeGreaterThanOrEqual(before);
      expect(lastSentWithKey('other')).toBeUndefined();
    });

    it('remembers nothing in paths mode, which never purges by sent key', async () => {
      process.env.CACHE_PURGE_MODE = 'paths';

      await send(['posts']);

      expect(lastSentWithKey('posts')).toBeUndefined();
    });

    it('does not remember the keys of a response the CDN may not store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';

      await send(['posts'], 'private, no-store');

      expect(lastSentWithKey('posts')).toBeUndefined();
    });

    it('forgets the least recently sent keys past a 4 MB heap budget', () => {
      const state = () => (globalThis as any)[Symbol.for('@pantheon-systems/nextjs-cache-handler/surrogate-keys')];
      // 20 characters and 80 bytes of overhead: 100 bytes each, so 41,943 fit.
      const key = (i: number) => `k${String(i).padStart(19, '0')}`;
      for (let i = 0; i < 30_000; i++) {
        rememberSentKeys([key(i)], 1);
      }
      rememberSentKeys([key(0)], 2); // sent again: now the most recent
      for (let i = 30_000; i < 50_000; i++) {
        rememberSentKeys([key(i)], 3);
      }

      expect(state().sentBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(state().sent.size).toBe(Math.floor((4 * 1024 * 1024) / 100));
      expect(lastSentWithKey(key(0))).toBe(2);
      expect(lastSentWithKey(key(1))).toBeUndefined();
      expect(lastSentWithKey(key(49_999))).toBe(3);
    });
  });

  describe('remembered keys for shared renders', () => {
    const remembered = (pathname: string) =>
      (globalThis as any)[Symbol.for('@pantheon-systems/nextjs-cache-handler/surrogate-keys')].recent.get(pathname);

    async function cacheControl(url: string): Promise<string | null> {
      const response = await fetch(url);
      await response.text();
      return response.headers.get('cache-control');
    }

    const tagged: Handler = (req, res) => {
      if (req.headers['x-render'] === '1') {
        recordResponseTags(
          req.url === '/invalid' ? ['posts', 'my tag'] : Array.from({ length: 400 }, (_, i) => `t${i}`)
        );
      }
      res.setHeader('x-nextjs-cache', 'HIT');
      res.setHeader('Cache-Control', 's-maxage=60');
      res.end('ok');
    };

    it('keeps at most the keys one header carries, and that the tags were cut', async () => {
      await withServer(tagged, async (base) => {
        await surrogateKey(`${base}/big`, { headers: { 'x-render': '1' } });
        expect(remembered('/big').keys).toHaveLength(DEFAULT_SURROGATE_KEYS_MAX);
        expect(remembered('/big').truncated).toBe(true);
        expect((await surrogateKey(`${base}/big`))?.split(' ')).toHaveLength(DEFAULT_SURROGATE_KEYS_MAX);
      });
    });

    it('sends a request that shares a cut or invalid render as no-store in keys mode', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(tagged, async (base) => {
        for (const path of ['/big', '/invalid']) {
          await fetch(`${base}${path}`, { headers: { 'x-render': '1' } }).then((r) => r.text());
          expect(await cacheControl(`${base}${path}`)).toBe('private, no-store');
        }
      });
    });

    it('does not remember the tags of a response the CDN may not store, or of an error', async () => {
      await withServer(
        (req, res) => {
          if (req.headers['x-render'] === '1') {
            recordResponseTags(['posts']);
          }
          res.statusCode = req.url === '/missing' ? 404 : 200;
          res.setHeader('x-nextjs-cache', 'HIT');
          res.setHeader('Cache-Control', req.url === '/private' ? 'private, no-store' : 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          for (const path of ['/private', '/missing']) {
            await fetch(`${base}${path}`, { headers: { 'x-render': '1' } }).then((r) => r.text());
            expect(remembered(path)).toBeUndefined();
          }
          expect(await surrogateKey(`${base}/missing`)).toBeNull();
        }
      );
    });

    it('does not remember the tags of a path over 2048 characters', async () => {
      const longest = `/${'a'.repeat(2047)}`;
      const tooLong = `${longest}a`;
      await withServer(tagged, async (base) => {
        for (const path of [longest, tooLong]) {
          await surrogateKey(`${base}${path}`, { headers: { 'x-render': '1' } });
        }
        expect(remembered(longest)).toBeDefined();
        expect(remembered(tooLong)).toBeUndefined();
        expect(await surrogateKey(`${base}${tooLong}`)).toBeNull();
      });
    });

    it('remembers tags recorded after the response was sent, as Next 15 records them', async () => {
      await withServer(
        (req, res) => {
          res.setHeader('x-nextjs-cache', req.headers['x-render'] === '1' ? 'MISS' : 'HIT');
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
          if (req.headers['x-render'] === '1') {
            recordResponseTags(['_N_T_/late', 'posts']);
          }
        },
        async (base) => {
          expect(await surrogateKey(`${base}/late`, { headers: { 'x-render': '1' } })).toBeNull();
          await delay(20);
          expect(await surrogateKey(`${base}/late`)).toBe('_N_T_/late posts');
        }
      );
    });
  });

  it('tags a Pages Router page with _N_T_<pathname>', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skey-pages-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const handler = new FileCacheHandler({} as any);
      const page = { kind: 'PAGES', html: '<p>hi</p>', pageData: {}, status: 200 } as any;
      await handler.set('/contact', page, {} as any);
      await handler.set('/index', page, {} as any);
      // getStaticProps redirect and notFound results.
      await handler.set(
        '/old',
        { kind: 'REDIRECT', props: { pageProps: { __N_REDIRECT: '/contact' } } } as any,
        {} as any
      );
      await handler.set('/gone', null, {} as any);
      await withServer(
        async (req, res) => {
          const key = ['/contact', '/index', '/old', '/gone'].find((k) => k === req.headers['x-key']) ?? '';
          await handler.get(key, { kind: 'PAGES', isFallback: false } as any);
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          expect(await surrogateKey(`${base}/contact`, { headers: { 'x-key': '/contact' } })).toBe('_N_T_/contact');
          expect(await surrogateKey(`${base}/`, { headers: { 'x-key': '/index' } })).toBe('_N_T_/ _N_T_/index');
          expect(await surrogateKey(`${base}/old`, { headers: { 'x-key': '/old' } })).toBe('_N_T_/old');
          expect(await surrogateKey(`${base}/gone`, { headers: { 'x-key': '/gone' } })).toBe('_N_T_/gone');
        }
      );
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tags a response sent while the entry Next just stored is still being written', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skey-set-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const handler = new FileCacheHandler({} as any);
      const writes: Array<() => void> = [];
      vi.spyOn(handler as any, 'writeCacheEntry').mockImplementation(
        () => new Promise<void>((resolve) => writes.push(resolve))
      );
      const page = {
        kind: 'APP_PAGE',
        html: '<p>hi</p>',
        rscData: undefined,
        headers: { 'x-next-cache-tags': '_N_T_/blog,posts' },
        status: 200,
      } as any;
      await withServer(
        async (_req, res) => {
          const stored = handler.set('/blog', page, {} as any);
          await delay(20);
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
          writes.forEach((finish) => finish());
          await stored;
        },
        async (base) => {
          expect(await surrogateKey(`${base}/blog`)).toBe('_N_T_/blog posts');
        }
      );
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tags a response with a 'use cache' entry's tags when the entry is stored and when the entry is read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skey-use-cache-'));
    try {
      const handler = new UseCacheFileHandler({ cacheDir: dir });
      const entry = () => ({
        value: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('v'));
            controller.close();
          },
        }),
        tags: ['post-1'],
        stale: 60,
        timestamp: Date.now(),
        expire: 3600,
        revalidate: 300,
      });
      await withServer(
        async (req, res) => {
          if (req.url === '/set') {
            await handler.set('fn', Promise.resolve(entry()));
          } else {
            await handler.get('fn', ['_N_T_/blog']);
          }
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          expect(await surrogateKey(`${base}/set`)).toBe('post-1');
          expect(await surrogateKey(`${base}/get`)).toBe('_N_T_/blog post-1');
        }
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('keys-only purge safety net (CACHE_PURGE_MODE=keys)', () => {
    async function cacheControl(url: string): Promise<string | null> {
      const response = await fetch(url);
      await response.text();
      return response.headers.get('cache-control');
    }

    const server: Handler = (req, res) => {
      if (req.url === '/page-no-tags') {
        recordResponseTags([]);
      } else if (req.url === '/page-invalid-tag') {
        recordResponseTags(['posts', 'my tag']);
      } else if (req.url === '/page-many-tags') {
        recordResponseTags(Array.from({ length: 5 }, (_, i) => `t${i}`));
      } else if (req.url === '/page-long-tags') {
        // 50 tags of 200 characters: under the key cap, about 10 KB joined.
        recordResponseTags(Array.from({ length: 50 }, (_, i) => `t${String(i).padStart(2, '0')}`.padEnd(200, 'x')));
      }
      // Pages come through Next's response cache, which sends
      // x-nextjs-cache; /api/data does not come through that cache.
      if (req.url?.startsWith('/page-') || req.url === '/follower') {
        res.setHeader('x-nextjs-cache', req.url === '/follower' ? 'HIT' : 'MISS');
      }
      if (req.url === '/explicit') {
        recordResponseTags([]);
        res.writeHead(200, { 'Cache-Control': 's-maxage=60', 'x-nextjs-cache': 'MISS' });
      } else {
        res.setHeader('Cache-Control', 's-maxage=60');
      }
      res.end('ok');
    };

    it('leaves a max-age response without s-maxage as it is, which only browsers cache', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const browserOnly: Handler = (req, res) => {
        if (req.url === '/tagged') {
          recordResponseTags(['posts', 'my tag']);
        }
        res.setHeader('Cache-Control', 'public, max-age=600');
        res.end('ok');
      };
      await withServer(browserOnly, async (base) => {
        for (const path of ['/untagged', '/tagged']) {
          expect(await cacheControl(`${base}${path}`)).toBe('public, max-age=600');
          expect(await surrogateKey(`${base}${path}`)).toBeNull();
        }
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('keeps an untagged response cacheable when the app set its own Surrogate-Key, with its path keys', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const appKeys: Handler = (req, res) => {
        if (req.url === '/write-head') {
          res.writeHead(200, { 'Cache-Control': 's-maxage=60', 'Surrogate-Key': 'product-7 products' });
        } else {
          res.setHeader('Cache-Control', 's-maxage=60');
          res.setHeader('Surrogate-Key', 'product-7 products');
        }
        res.end('ok');
      };
      await withServer(appKeys, async (base) => {
        for (const path of ['/set-header', '/write-head']) {
          expect(await cacheControl(`${base}${path}`)).toBe('s-maxage=60');
          expect(await surrogateKey(`${base}${path}`)).toBe(
            `_N_T_/layout _N_T_${path} _N_T_${path}/layout _N_T_${path}/page product-7 products`
          );
        }
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('keeps an untagged response cacheable when the app set its own Cache-Tag, with its path keys', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const appTags: Handler = (_req, res) => {
        res.setHeader('Cache-Control', 's-maxage=60');
        res.setHeader('Cache-Tag', 'product-7, products');
        res.end('ok');
      };
      await withServer(appTags, async (base) => {
        expect(await cacheControl(`${base}/a`)).toBe('s-maxage=60');
        expect(await surrogateKey(`${base}/a`)).toBe(
          '_N_T_/a _N_T_/a/layout _N_T_/a/page _N_T_/layout product-7 products'
        );
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('sends an untagged response whose own Surrogate-Key is not valid as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const appKeys: Handler = (_req, res) => {
        res.setHeader('Cache-Control', 's-maxage=60');
        res.setHeader('Surrogate-Key', `products ${'k'.repeat(300)}`);
        res.end('ok');
      };
      await withServer(appKeys, async (base) => {
        expect(await cacheControl(`${base}/a`)).toBe('private, no-store');
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(1);
    });

    it('sends a cacheable page from the response cache with no tags as private, no-store and counts it', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/page-no-tags`)).toBe('private, no-store');
        expect(await cacheControl(`${base}/explicit`)).toBe('private, no-store');
        expect(await surrogateKey(`${base}/page-no-tags`)).toBeNull();
        expect(await cacheControl(`${base}/follower`)).toBe('private, no-store');
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(4);
    });

    it('sends a page whose tags were cut by the cap as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      process.env.CACHE_SURROGATE_KEYS_MAX = '3';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/page-many-tags`)).toBe('private, no-store');
        expect(await surrogateKey(`${base}/page-many-tags`)).toBeNull();
      });
    });

    it('sends a page whose tags are over the byte cap as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/page-long-tags`)).toBe('private, no-store');
        expect(await surrogateKey(`${base}/page-long-tags`)).toBeNull();
      });
      expect(getSurrogateKeyMetrics().truncations).toBe(2);
    });

    it('sends a page with a tag that is not valid as a key as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/page-invalid-tag`)).toBe('private, no-store');
        expect(await surrogateKey(`${base}/page-invalid-tag`)).toBeNull();
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(2);
    });

    describe('when the Surrogate-Key header cannot be set', () => {
      const failing: Handler = (_req, res) => {
        const setHeader = res.setHeader.bind(res);
        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name === 'Surrogate-Key') {
            throw new Error('setHeader failed');
          }
          return setHeader(name, value);
        }) as typeof res.setHeader;
        recordResponseTags(['posts']);
        res.setHeader('Cache-Control', 's-maxage=60');
        res.end('ok');
      };

      it('still sends the response, as private, no-store in keys mode', async () => {
        process.env.CACHE_PURGE_MODE = 'keys';
        await withServer(failing, async (base) => {
          const response = await fetch(`${base}/a`);
          expect(await response.text()).toBe('ok');
          expect(response.headers.get('cache-control')).toBe('private, no-store');
        });
        expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(1);
      });

      it('still sends the response unchanged outside keys mode', async () => {
        await withServer(failing, async (base) => {
          const response = await fetch(`${base}/a`);
          expect(await response.text()).toBe('ok');
          expect(response.headers.get('cache-control')).toBe('s-maxage=60');
        });
      });
    });

    it('gives a cacheable response from outside the response cache, such as a route handler, its path and layout keys', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/api/data`)).toBe('s-maxage=60');
        expect(await surrogateKey(`${base}/api/data?page=2`)).toBe(
          '_N_T_/api/data _N_T_/api/data/layout _N_T_/api/data/page _N_T_/api/layout _N_T_/layout'
        );
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
      expect(getSurrogateKeyMetrics().pathKeysAdded).toBe(2);
      expect(lastSentWithKey('_N_T_/api/data')).toBeDefined();
    });

    it('gives a Pages Router data route the keys of its page', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await surrogateKey(`${base}/_next/data/build-1/blog/post.json`)).toBe(
          '_N_T_/blog/layout _N_T_/blog/post _N_T_/blog/post/layout _N_T_/blog/post/page _N_T_/layout'
        );
        expect(await surrogateKey(`${base}/_next/data/build-1/index.json`)).toBe(
          '_N_T_/ _N_T_/index _N_T_/layout _N_T_/page'
        );
      });
    });

    it('leaves basePath out of the keys, as revalidatePath leaves basePath out', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skey-basepath-'));
      fs.mkdirSync(path.join(dir, '.next'));
      fs.writeFileSync(
        path.join(dir, '.next', 'required-server-files.json'),
        JSON.stringify({ config: { basePath: '/docs' } })
      );
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
      resetSiteUrlConfigForTests();
      try {
        await withServer(server, async (base) => {
          expect(await surrogateKey(`${base}/docs/api/x`)).toBe(
            '_N_T_/api/layout _N_T_/api/x _N_T_/api/x/layout _N_T_/api/x/page _N_T_/layout'
          );
          expect(await surrogateKey(`${base}/docs`)).toBe('_N_T_/ _N_T_/index _N_T_/layout _N_T_/page');
          // Next has already removed basePath from some request URLs.
          expect(await surrogateKey(`${base}/api/x`)).toBe(
            '_N_T_/api/layout _N_T_/api/x _N_T_/api/x/layout _N_T_/api/x/page _N_T_/layout'
          );
          expect(await surrogateKey(`${base}/docs/_next/data/build-1/a.json`)).toBe(
            '_N_T_/a _N_T_/a/layout _N_T_/a/page _N_T_/layout'
          );
        });
      } finally {
        cwd.mockRestore();
        resetSiteUrlConfigForTests();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('sends a response from outside the response cache whose path is not valid as a key as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/api/a,b`)).toBe('private, no-store');
        expect(await cacheControl(`${base}/api/${'x'.repeat(300)}`)).toBe('private, no-store');
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(2);
    });

    it('gives such a response its path keys outside keys mode too, without remembering them as sent in paths mode', async () => {
      for (const mode of ['paths', 'both']) {
        process.env.CACHE_PURGE_MODE = mode;
        await withServer(server, async (base) => {
          expect(await cacheControl(`${base}/api/${mode}`)).toBe('s-maxage=60');
          expect(await surrogateKey(`${base}/api/${mode}`)).toBe(
            [
              `_N_T_/api/${mode}`,
              `_N_T_/api/${mode}/layout`,
              `_N_T_/api/${mode}/page`,
              '_N_T_/api/layout',
              '_N_T_/layout',
            ]
              .sort()
              .join(' ')
          );
        });
      }
      expect(lastSentWithKey('_N_T_/api/paths')).toBeUndefined();
      expect(lastSentWithKey('_N_T_/api/both')).toBeDefined();
    });

    it('uses keys mode, with path keys for untagged responses, when neither switch is set', async () => {
      delete process.env.CACHE_PURGE_MODE;
      delete process.env.CACHE_SURROGATE_KEYS;
      await withServer(server, async (base) => {
        expect(await surrogateKey(`${base}/api/data`)).toBe(
          '_N_T_/api/data _N_T_/api/data/layout _N_T_/api/data/page _N_T_/api/layout _N_T_/layout'
        );
        expect(await cacheControl(`${base}/page-no-tags`)).toBe('private, no-store');
      });
    });

    it('leaves build output alone, which has no tags by design', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/_next/static/app.js`)).toBe('s-maxage=60');
        expect(await cacheControl(`${base}/docs/_next/static/app.js`)).toBe('s-maxage=60');
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('leaves optimized images alone, which carry x-nextjs-cache but never tags', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const image: Handler = (_req, res) => {
        res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
        res.setHeader('X-Nextjs-Cache', 'HIT');
        res.end('img');
      };
      await withServer(image, async (base) => {
        expect(await cacheControl(`${base}/_next/image?url=%2Fa.png&w=64&q=75`)).toBe(
          'public, max-age=60, must-revalidate'
        );
        expect(await cacheControl(`${base}/docs/_next/image?url=%2Fa.png&w=64&q=75`)).toBe(
          'public, max-age=60, must-revalidate'
        );
        // trailingSlash: true
        expect(await cacheControl(`${base}/_next/image/?url=%2Fa.png&w=64&q=75`)).toBe(
          'public, max-age=60, must-revalidate'
        );
      });
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('sends a cacheable response whose request started before capture loaded as private, no-store', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      uninstallSurrogateKeyCapture();
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => (release = resolve));
      await withServer(
        async (_req, res) => {
          // Next 15 loads the handler, and with it this module, during the first request.
          await loaded;
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          const pending = cacheControl(`${base}/first`);
          await delay(20);
          installSurrogateKeyCapture();
          release();
          expect(await pending).toBe('private, no-store');
        }
      );
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(1);
    });

    it('keeps a response that started before capture loaded when the app set its own Surrogate-Key', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      uninstallSurrogateKeyCapture();
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => (release = resolve));
      await withServer(
        async (_req, res) => {
          await loaded;
          res.setHeader('Cache-Control', 's-maxage=60');
          res.setHeader('Surrogate-Key', 'products');
          res.end('ok');
        },
        async (base) => {
          const pending = cacheControl(`${base}/first`);
          await delay(20);
          installSurrogateKeyCapture();
          release();
          expect(await pending).toBe('s-maxage=60');
        }
      );
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });

    it('reaches a response in flight whose writeHead was saved before capture loaded', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      uninstallSurrogateKeyCapture();
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => (release = resolve));
      await withServer(
        async (req, res) => {
          // Next's compression replaces writeHead with a wrapper around the one it found.
          const saved = res.writeHead;
          res.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
            return (saved as (...a: unknown[]) => http.ServerResponse).apply(this, args);
          } as typeof res.writeHead;
          await loaded;
          res.setHeader('Cache-Control', req.url === '/first' ? 's-maxage=60' : 'public, max-age=31536000, immutable');
          res.end('ok');
        },
        async (base) => {
          const page = cacheControl(`${base}/first`);
          const chunk = cacheControl(`${base}/_next/static/app.js`);
          await delay(20);
          installSurrogateKeyCapture();
          release();
          expect(await page).toBe('private, no-store');
          expect(await chunk).toBe('public, max-age=31536000, immutable');
        }
      );
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(1);
    });

    it('leaves a response that started before capture loaded alone outside keys mode', async () => {
      process.env.CACHE_PURGE_MODE = 'paths';
      uninstallSurrogateKeyCapture();
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => (release = resolve));
      await withServer(
        async (_req, res) => {
          await loaded;
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          const pending = cacheControl(`${base}/first`);
          await delay(20);
          installSurrogateKeyCapture();
          release();
          expect(await pending).toBe('s-maxage=60');
        }
      );
    });

    it('changes nothing outside keys mode, where path purges still cover the page', async () => {
      for (const mode of ['paths', 'both']) {
        process.env.CACHE_PURGE_MODE = mode;
        await withServer(server, async (base) => {
          expect(await cacheControl(`${base}/page-no-tags`)).toBe('s-maxage=60');
          expect(await cacheControl(`${base}/page-many-tags`)).toBe('s-maxage=60');
          expect(await surrogateKey(`${base}/page-invalid-tag`)).toBe('posts');
          // Over the byte cap, the first 39 keys (7,838 bytes) are sent, so Cloud Run does not drop the header.
          const longKeys = (await surrogateKey(`${base}/page-long-tags`)) ?? '';
          expect(longKeys.split(' ')).toHaveLength(39);
          expect(longKeys.length).toBeLessThanOrEqual(SURROGATE_KEY_MAX_BYTES);
        });
      }
      expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(0);
    });
  });

  describe('keys from Next.js request metadata, for responses without Next tags', () => {
    const NEXT_REQUEST_META = Symbol.for('NextInternalRequestMeta');
    // The metadata Next sets on the request, by URL: the route file that
    // served the request and, after a rewrite (Next 16), the path the
    // request was rewritten to.
    const routes: Record<string, { page?: string; rewrittenPathname?: string } | null> = {
      '/api/products/7': { page: '/api/products/[id]/route' },
      '/deals/7': { page: '/api/products/[id]/route', rewrittenPathname: '/api/products/7' },
      '/blog/hello': { page: '/blog/[slug]' },
      '/no-match': {},
      '/no-meta': null,
    };
    const server: Handler = (req, res) => {
      const url = req.url?.split('?')[0] ?? '';
      // Any other /api/products/<id> is served by the same route file.
      const route =
        url in routes ? routes[url] : url.startsWith('/api/products/') ? { page: '/api/products/[id]/route' } : null;
      if (route) {
        (req as unknown as Record<symbol, unknown>)[NEXT_REQUEST_META] = {
          ...(route.page ? { match: { definition: { page: route.page } } } : {}),
          ...(route.rewrittenPathname ? { rewrittenPathname: route.rewrittenPathname } : {}),
        };
      }
      res.setHeader('Cache-Control', 's-maxage=60');
      res.end('ok');
    };

    beforeEach(() => {
      process.env.CACHE_PURGE_MODE = 'keys';
    });

    it('adds the tags of the App Router route file that served the response', async () => {
      await withServer(server, async (base) => {
        expect((await surrogateKey(`${base}/api/products/7`))?.split(' ')).toEqual(
          [
            '_N_T_/layout',
            '_N_T_/api/layout',
            '_N_T_/api/products/layout',
            '_N_T_/api/products/7/layout',
            '_N_T_/api/products/7',
            '_N_T_/api/products/7/page',
            '_N_T_/api/products/[id]/layout',
            '_N_T_/api/products/[id]/route',
          ].sort()
        );
      });
    });

    it('adds the keys of the path a rewrite sent the request to', async () => {
      await withServer(server, async (base) => {
        const keys = (await surrogateKey(`${base}/deals/7`))?.split(' ');
        expect(keys).toEqual(expect.arrayContaining(['_N_T_/deals/7', '_N_T_/deals/7/page', '_N_T_/deals/layout']));
        expect(keys).toEqual(
          expect.arrayContaining(['_N_T_/api/products/7', '_N_T_/api/products/7/page', '_N_T_/api/products/[id]/route'])
        );
      });
    });

    it('adds no route-file tags for a Pages Router page, or when Next matched no route', async () => {
      await withServer(server, async (base) => {
        expect(await surrogateKey(`${base}/blog/hello`)).toBe(
          '_N_T_/blog/hello _N_T_/blog/hello/layout _N_T_/blog/hello/page _N_T_/blog/layout _N_T_/layout'
        );
        expect(await surrogateKey(`${base}/no-match`)).toBe(
          '_N_T_/layout _N_T_/no-match _N_T_/no-match/layout _N_T_/no-match/page'
        );
      });
    });

    it('warns once per process when the request has no Next.js metadata, and gives the URL its keys', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await withServer(server, async (base) => {
          await surrogateKey(`${base}/blog/hello`);
          await surrogateKey(`${base}/no-match`);
          expect(warn).not.toHaveBeenCalled();
          expect(await surrogateKey(`${base}/no-meta`)).toBe(
            '_N_T_/layout _N_T_/no-meta _N_T_/no-meta/layout _N_T_/no-meta/page'
          );
          await surrogateKey(`${base}/no-meta?again`);
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('Next.js request metadata not found');
      } finally {
        warn.mockRestore();
      }
    });

    it('remembers 3 new keys as sent for each URL of a dynamic route, so the 4 MB map holds over 13,000 of them', async () => {
      await withServer(server, async (base) => {
        await surrogateKey(`${base}/api/products/1`);
        const first = sentKeysSizeForTests();
        // Each further URL of the route adds its own layout, path and
        // /page keys; the rest the URL shares.
        for (let id = 2; id <= 101; id++) {
          await surrogateKey(`${base}/api/products/${id}`);
        }
        const after = sentKeysSizeForTests();
        expect(after.keys - first.keys).toBe(300);
        const bytesPerUrl = (after.bytes - first.bytes) / 100;
        // 3 keys of 21 to 29 characters, at 80 bytes of heap each beyond their characters.
        expect(bytesPerUrl).toBeLessThan(320);
        expect(Math.floor((4 * 1024 * 1024) / bytesPerUrl)).toBeGreaterThan(13_000);
      });
    });
  });

  describe('per-response warnings', () => {
    // A page from the response cache whose tags were not recorded.
    const untagged: Handler = (_req, res) => {
      res.setHeader('x-nextjs-cache', 'HIT');
      res.setHeader('Cache-Control', 's-maxage=60');
      res.end('ok');
    };

    function warningLines(warn: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
      return warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    }

    it('logs one JSON warning with a severity per path per interval, and counts every override', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_000_000);
        await withServer(untagged, async (base) => {
          for (let i = 0; i < 5; i++) {
            await fetch(`${base}/api/a`).then((r) => r.text());
          }
          await fetch(`${base}/api/b`).then((r) => r.text());
          now.mockReturnValue(1_000_000 + 60_000);
          await fetch(`${base}/api/a`).then((r) => r.text());
        });
        const lines = warningLines(warn);
        expect(lines.map((line) => line.message)).toEqual([
          "[SurrogateKeys] /api/a: sent as private, no-store (no tags captured), so the CDN keeps no copy it can't purge by key",
          "[SurrogateKeys] /api/b: sent as private, no-store (no tags captured), so the CDN keeps no copy it can't purge by key",
          "[SurrogateKeys] /api/a: sent as private, no-store (no tags captured), so the CDN keeps no copy it can't purge by key",
        ]);
        expect(lines.every((line) => line.severity === 'WARNING' && line.logger === 'SurrogateKeys')).toBe(true);
        expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(7);
      } finally {
        now.mockRestore();
        warn.mockRestore();
      }
    });

    it('logs at most 100 warnings per interval in all', async () => {
      process.env.CACHE_PURGE_MODE = 'keys';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await withServer(untagged, async (base) => {
          for (let i = 0; i < 105; i++) {
            await fetch(`${base}/p${i}`).then((r) => r.text());
          }
        });
        expect(warningLines(warn)).toHaveLength(100);
        expect(getSurrogateKeyMetrics().noStoreOverrides).toBe(105);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('stale responses kept out of the CDN (CACHE_STALE_NO_CDN=on)', () => {
    const server: Handler = (req, res) => {
      const state = req.url?.slice(1).split('?')[0].toUpperCase() ?? '';
      if (state === 'EXPLICIT') {
        res.writeHead(200, { 'x-nextjs-cache': 'STALE', 'Cache-Control': 's-maxage=60, stale-while-revalidate=300' });
      } else {
        res.setHeader('x-nextjs-cache', state);
        res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
      }
      res.end('ok');
    };

    async function cacheControl(url: string, init?: RequestInit): Promise<string | null> {
      const response = await fetch(url, init);
      await response.text();
      return response.headers.get('cache-control');
    }

    it('sends a stale response as public, max-age=0, must-revalidate', async () => {
      process.env.CACHE_STALE_NO_CDN = 'on';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/stale`)).toBe('public, max-age=0, must-revalidate');
        expect(await cacheControl(`${base}/explicit`)).toBe('public, max-age=0, must-revalidate');
        expect(await cacheControl(`${base}/hit`)).toBe('s-maxage=60, stale-while-revalidate=300');
        expect(await cacheControl(`${base}/stale`, { method: 'POST' })).toBe('s-maxage=60, stale-while-revalidate=300');
      });
    });

    it('leaves optimized images alone, which Next can mark STALE on every request', async () => {
      process.env.CACHE_STALE_NO_CDN = 'on';
      const image: Handler = (_req, res) => {
        res.setHeader('X-Nextjs-Cache', 'STALE');
        res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
        res.end('img');
      };
      await withServer(image, async (base) => {
        expect(await cacheControl(`${base}/_next/image?url=%2Fa.png&w=64&q=75`)).toBe(
          'public, max-age=60, must-revalidate'
        );
      });
    });

    it('works with tag capture off, and changes nothing when the switch is off', async () => {
      delete process.env.CACHE_SURROGATE_KEYS;
      process.env.CACHE_STALE_NO_CDN = 'on';
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/stale`)).toBe('public, max-age=0, must-revalidate');
      });
      delete process.env.CACHE_STALE_NO_CDN;
      await withServer(server, async (base) => {
        expect(await cacheControl(`${base}/stale`)).toBe('s-maxage=60, stale-while-revalidate=300');
      });
    });
  });

  describe('metrics summary line', () => {
    it('counts responses, keys per response, truncations and stale overrides, then logs one JSON line', async () => {
      process.env.CACHE_SURROGATE_KEYS_MAX = '40';
      process.env.CACHE_STALE_NO_CDN = 'on';
      await withServer(
        (req, res) => {
          const count = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('n'));
          recordResponseTags(Array.from({ length: count }, (_, i) => `t${i}`));
          if (req.url?.startsWith('/stale')) {
            res.setHeader('x-nextjs-cache', 'STALE');
          }
          res.setHeader('Cache-Control', 's-maxage=60');
          res.end('ok');
        },
        async (base) => {
          await surrogateKey(`${base}/a?n=1`);
          await surrogateKey(`${base}/b?n=3`);
          await surrogateKey(`${base}/c?n=30`);
          // Outside keys mode a truncated page keeps its first 40 keys, sorted.
          const truncated = (await surrogateKey(`${base}/d?n=50`))?.split(' ');
          expect(truncated).toHaveLength(40);
          expect(truncated).toEqual(
            Array.from({ length: 50 }, (_, i) => `t${i}`)
              .sort()
              .slice(0, 40)
          );
          await surrogateKey(`${base}/stale?n=2`);
        }
      );

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const metrics = flushSurrogateKeyMetrics();
        expect(metrics).toEqual({
          responsesWithKeys: 5,
          keysPerResponse: { le1: 1, le5: 2, le50: 2 },
          truncations: 1,
          pathKeysAdded: 0,
          noStoreOverrides: 0,
          staleKeptOutOfCdn: 1,
        });
        expect(log).toHaveBeenCalledTimes(1);
        const line = JSON.parse(log.mock.calls[0][0] as string);
        expect(line).toMatchObject({
          severity: 'INFO',
          logger: 'SurrogateKeys',
          intervalSeconds: 60,
          responsesWithKeys: 5,
        });

        // The count starts again, and an empty interval logs nothing.
        expect(getSurrogateKeyMetrics().responsesWithKeys).toBe(0);
        expect(flushSurrogateKeyMetrics()).toBeNull();
        expect(log).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    });
  });
});
