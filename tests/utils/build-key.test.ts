import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

let mockGeneration = 'build-A';
vi.mock('../../src/utils/build-detection.js', () => ({
  getBuildId: () => mockGeneration,
  getCacheGenerationId: () => mockGeneration,
  isBuildPhase: () => false,
}));

const { buildSurrogateKey, currentBuildKeyMeta, resetBuildSurrogateKeyForTests, BUILD_KEY_PREFIX } =
  await import('../../src/utils/build-key.js');
const { installSurrogateKeyCapture, uninstallSurrogateKeyCapture, recordResponseTags, lastSentWithKey } =
  await import('../../src/utils/surrogate-keys.js');
const { previousBuildKeyToPurge } = await import('../../src/edge/edge-cache-clear.js');
const { resolveDeployPurge, resetPurgeModeWarningsForTests } = await import('../../src/edge/purge-mode.js');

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

async function headers(url: string): Promise<{ surrogateKey: string | null; cacheControl: string | null }> {
  const response = await fetch(url);
  await response.text();
  return { surrogateKey: response.headers.get('surrogate-key'), cacheControl: response.headers.get('cache-control') };
}

/** Serves `path` once with `cacheControl`, after recording `tags` and setting `extra` headers. */
async function serveOnce(
  path: string,
  cacheControl: string,
  tags: string[] = [],
  extra: Record<string, string> = {}
): Promise<{ surrogateKey: string | null; cacheControl: string | null }> {
  let result!: { surrogateKey: string | null; cacheControl: string | null };
  await withServer(
    (_req, res) => {
      recordResponseTags(tags);
      for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
      res.setHeader('Cache-Control', cacheControl);
      res.end('ok');
    },
    async (base) => {
      result = await headers(`${base}${path}`);
    }
  );
  return result;
}

describe('buildSurrogateKey', () => {
  it('is the prefix and 16 hex characters, the same for the same generation', () => {
    const key = buildSurrogateKey('build-A');
    expect(key).toMatch(new RegExp(`^${BUILD_KEY_PREFIX}[0-9a-f]{16}$`));
    expect(buildSurrogateKey('build-A')).toBe(key);
  });

  it('differs when the build ID or the deployment ID differs', () => {
    const keys = new Set([
      buildSurrogateKey('build-A'),
      buildSurrogateKey('build-B'),
      buildSurrogateKey('build-A:dpl-1'),
      buildSurrogateKey('build-A:dpl-2'),
    ]);
    expect(keys.size).toBe(4);
  });

  it('is valid as a key, without "/", whatever the IDs hold', () => {
    const key = buildSurrogateKey('custom/build id:déploiement 1')!;
    expect(key).toMatch(/^[\x21-\x2b\x2d-\x7e]+$/);
    expect(key).not.toContain('/');
  });

  it('is null for a fallback generation, which differs per process, or none', () => {
    expect(buildSurrogateKey('fallback-1765400000000')).toBeNull();
    expect(buildSurrogateKey('')).toBeNull();
  });
});

describe('build key in the build metadata', () => {
  afterEach(() => {
    delete process.env.CACHE_SURROGATE_KEYS;
  });

  it("records the generation's key while Surrogate-Key capture is on", () => {
    expect(currentBuildKeyMeta('build-A')).toEqual({ buildKey: buildSurrogateKey('build-A') });
  });

  it('records none with CACHE_SURROGATE_KEYS=off, since no response carries it', () => {
    process.env.CACHE_SURROGATE_KEYS = 'off';
    expect(currentBuildKeyMeta('build-A')).toEqual({});
  });

  it('records none for a fallback generation', () => {
    expect(currentBuildKeyMeta('fallback-1')).toEqual({});
  });
});

describe('which purge a new build sends', () => {
  afterEach(() => {
    delete process.env.CACHE_DEPLOY_PURGE;
    resetPurgeModeWarningsForTests();
  });

  it("purges the previous build's recorded key", () => {
    const key = buildSurrogateKey('build-A')!;
    expect(previousBuildKeyToPurge(key)).toBe(key);
  });

  it('purges the whole site when no valid key was recorded', () => {
    for (const recorded of [undefined, null, '', 42, 'posts', '_NCH_BUILD_xyz', `${buildSurrogateKey('a')}/x`]) {
      expect(previousBuildKeyToPurge(recorded)).toBeUndefined();
    }
  });

  it('purges the whole site with CACHE_DEPLOY_PURGE=full', () => {
    process.env.CACHE_DEPLOY_PURGE = ' FULL ';
    expect(previousBuildKeyToPurge(buildSurrogateKey('build-A'))).toBeUndefined();
  });

  it('reads an unknown CACHE_DEPLOY_PURGE as key, and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveDeployPurge('nuke')).toBe('key');
      expect(resolveDeployPurge('nuke')).toBe('key');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('CACHE_DEPLOY_PURGE="nuke" is not one of key, full; using key');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('build key on responses', () => {
  const ENV = ['CACHE_SURROGATE_KEYS', 'CACHE_SURROGATE_KEYS_MAX', 'CACHE_PURGE_MODE'];
  const previous = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  const keyA = buildSurrogateKey('build-A')!;

  beforeEach(() => {
    mockGeneration = 'build-A';
    resetBuildSurrogateKeyForTests();
    uninstallSurrogateKeyCapture();
    process.env.CACHE_SURROGATE_KEYS = 'on';
    process.env.CACHE_PURGE_MODE = 'keys';
    installSurrogateKeyCapture();
  });

  afterEach(() => {
    uninstallSurrogateKeyCapture();
    resetBuildSurrogateKeyForTests();
    for (const name of ENV) {
      if (previous[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[name];
      }
    }
  });

  it("adds the build key to a tagged response's keys, but does not remember it as sent", async () => {
    expect(await serveOnce('/posts', 's-maxage=60', ['posts'])).toEqual({
      surrogateKey: `posts ${keyA}`,
      cacheControl: 's-maxage=60',
    });
    expect(lastSentWithKey('posts')).toBeDefined();
    expect(lastSentWithKey(keyA)).toBeUndefined();
  });

  it("adds it to the app's own keys", async () => {
    const sent = await serveOnce('/api/products', 's-maxage=60', [], { 'Surrogate-Key': 'products' });
    expect(sent.surrogateKey?.split(' ')).toContain('products');
    expect(sent.surrogateKey?.split(' ')).toContain(keyA);
  });

  it('adds nothing to a response the CDN does not store', async () => {
    expect(await serveOnce('/posts', 'private, no-store', ['posts'])).toEqual({
      surrogateKey: null,
      cacheControl: 'private, no-store',
    });
  });

  it('still sends a response with no tags as no-store in keys mode: the build key alone does not make it purgeable', async () => {
    const sent = await serveOnce('/cached', 's-maxage=60', [], { 'x-nextjs-cache': 'HIT' });
    expect(sent).toEqual({ surrogateKey: null, cacheControl: 'private, no-store' });
  });

  it('gives a response with no tags only the build key in paths mode, so the next deploy purges it', async () => {
    process.env.CACHE_PURGE_MODE = 'paths';
    const sent = await serveOnce('/cached', 's-maxage=60', [], { 'x-nextjs-cache': 'HIT' });
    expect(sent).toEqual({ surrogateKey: keyA, cacheControl: 's-maxage=60' });
  });

  it('gives an optimized image the CDN stores (public, max-age) only the build key', async () => {
    for (const path of ['/_next/image?url=%2Flogo.png&w=64&q=75', '/docs/_next/image/?url=%2Fa.png&w=64&q=75']) {
      expect(await serveOnce(path, 'public, max-age=14400, must-revalidate')).toEqual({
        surrogateKey: keyA,
        cacheControl: 'public, max-age=14400, must-revalidate',
      });
    }
  });

  it('gives an optimized image the CDN does not store no key', async () => {
    for (const cacheControl of ['private, max-age=60', 'public, max-age=0', 'public, no-store, max-age=60']) {
      expect((await serveOnce('/_next/image?url=%2Flogo.png&w=64&q=75', cacheControl)).surrogateKey).toBeNull();
    }
  });

  it('gives a /_next/static/ file no key: its name changes with its content', async () => {
    expect(await serveOnce('/_next/static/chunks/app.js', 's-maxage=31536000')).toEqual({
      surrogateKey: null,
      cacheControl: 's-maxage=31536000',
    });
  });

  it('sends nothing with CACHE_SURROGATE_KEYS=off', async () => {
    process.env.CACHE_SURROGATE_KEYS = 'off';
    expect((await serveOnce('/posts', 's-maxage=60', ['posts'])).surrogateKey).toBeNull();
    expect((await serveOnce('/_next/image?url=%2Fa.png&w=64&q=75', 'public, max-age=60')).surrogateKey).toBeNull();
  });

  it('adds no key for a fallback generation', async () => {
    mockGeneration = 'fallback-1765400000000';
    resetBuildSurrogateKeyForTests();
    expect((await serveOnce('/posts', 's-maxage=60', ['posts'])).surrogateKey).toBe('posts');
  });

  describe('counts toward CACHE_SURROGATE_KEYS_MAX', () => {
    beforeEach(() => {
      process.env.CACHE_SURROGATE_KEYS_MAX = '3';
    });

    it('fits two tags and the build key in 3', async () => {
      expect((await serveOnce('/p', 's-maxage=60', ['a', 'b'])).surrogateKey).toBe(`a b ${keyA}`);
    });

    it('sends a response with 3 tags as no-store in keys mode', async () => {
      expect((await serveOnce('/p', 's-maxage=60', ['a', 'b', 'c'])).cacheControl).toBe('private, no-store');
    });

    it('truncates 3 tags to 2 and keeps the build key in paths mode', async () => {
      process.env.CACHE_PURGE_MODE = 'paths';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect((await serveOnce('/p', 's-maxage=60', ['a', 'b', 'c'])).surrogateKey).toBe(`a b ${keyA}`);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('a response whose request started before capture loaded', () => {
    async function serveBeforeCapture(
      setHeaders: (res: http.ServerResponse) => void
    ): Promise<{ surrogateKey: string | null; cacheControl: string | null }> {
      uninstallSurrogateKeyCapture();
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => (release = resolve));
      let result!: { surrogateKey: string | null; cacheControl: string | null };
      await withServer(
        async (_req, res) => {
          await loaded;
          setHeaders(res);
          res.end('ok');
        },
        async (base) => {
          const pending = headers(`${base}/first`);
          await delay(20);
          installSurrogateKeyCapture();
          release();
          result = await pending;
        }
      );
      return result;
    }

    it("gets the build key with the app's own keys in keys mode", async () => {
      const sent = await serveBeforeCapture((res) => {
        res.setHeader('Cache-Control', 's-maxage=60');
        res.setHeader('Surrogate-Key', 'products');
      });
      expect(sent).toEqual({ surrogateKey: `products ${keyA}`, cacheControl: 's-maxage=60' });
    });

    it('is still sent as no-store in keys mode without keys of its own', async () => {
      const sent = await serveBeforeCapture((res) => res.setHeader('Cache-Control', 's-maxage=60'));
      expect(sent).toEqual({ surrogateKey: null, cacheControl: 'private, no-store' });
    });

    it('gets the build key in paths mode, so the next deploy purges it', async () => {
      process.env.CACHE_PURGE_MODE = 'paths';
      const sent = await serveBeforeCapture((res) => res.setHeader('Cache-Control', 's-maxage=60'));
      expect(sent).toEqual({ surrogateKey: keyA, cacheControl: 's-maxage=60' });
    });
  });
});
