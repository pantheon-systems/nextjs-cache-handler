/**
 * Surrogate-Key capture in real `next start` processes. Runs only with
 * SURROGATE_KEYS_INTEGRATION set, as its own step after the main suite,
 * because this suite builds the same app and two builds in one directory can't
 * run at once.
 */

import { spawn, type ChildProcess } from 'child_process'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import * as fs from 'fs/promises'
import * as path from 'path'

const describeWhenEnabled = process.env.SURROGATE_KEYS_INTEGRATION ? describe : describe.skip

// The app under test: example/ (Next 16) or fixtures/next15.
const nextMajor = Number(
  JSON.parse(readFileSync(path.join(process.cwd(), 'node_modules', 'next', 'package.json'), 'utf8')).version.split('.')[0]
)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Server {
  base: string
  process: ChildProcess
}

/** Runs `npm run <script>` and resolves once it exits 0. */
function run(script: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script], { stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production' } })
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`npm run ${script} exited ${code}`))))
  })
}

/** Starts `next start` and resolves as soon as the server prints Ready, so the
 * first requests hit a cold server. */
function start(port: number, env: Record<string, string | undefined>): Promise<Server> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'start', '--', '-p', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: { ...process.env, NODE_ENV: 'production', CACHE_SURROGATE_KEYS: undefined, ...env },
    })
    const timeout = setTimeout(() => reject(new Error(`next start on ${port} timed out`)), 60_000)
    child.stdout?.on('data', (data) => {
      if (String(data).includes('Ready')) {
        clearTimeout(timeout)
        resolve({ base: `http://localhost:${port}`, process: child })
      }
    })
    child.stderr?.on('data', (data) => console.error(`[next ${port}]`, String(data)))
    child.on('error', reject)
  })
}

async function stop(server: Server | undefined): Promise<void> {
  if (!server?.process.pid) return
  const closed = new Promise((resolve) => server.process.on('close', resolve))
  try {
    process.kill(-server.process.pid, 'SIGTERM')
  } catch (err: any) {
    if (err.code !== 'ESRCH') throw err
  }
  await Promise.race([closed, sleep(5000)])
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url)
  await response.text()
  return response
}

const BUILD_KEY_PREFIX = '_NCH_BUILD_'
const allKeysOf = (response: Response): string[] => response.headers.get('surrogate-key')?.split(' ') ?? []
/** The keys from tags, without the build key every cacheable response carries (tested on its own). */
const keysOf = (response: Response): string[] => allKeysOf(response).filter((key) => !key.startsWith(BUILD_KEY_PREFIX))
const buildKeysOf = (response: Response): string[] =>
  allKeysOf(response).filter((key) => key.startsWith(BUILD_KEY_PREFIX))
/** The build key the handler derives from the build ID (no deployment ID is set here). */
function expectedBuildKey(): string {
  const buildId = readFileSync(path.join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim()
  return BUILD_KEY_PREFIX + createHash('sha256').update(buildId).digest('hex').slice(0, 16)
}

describeWhenEnabled('Surrogate-Key capture in next start', () => {
  const preload = path.join(
    process.cwd(),
    'node_modules',
    '@pantheon-systems',
    'nextjs-cache-handler',
    'dist',
    'utils',
    'surrogate-keys.js'
  )

  beforeAll(async () => {
    await run('build')
  }, 300_000)

  describe('with CACHE_SURROGATE_KEYS=on', () => {
    let server: Server

    beforeAll(async () => {
      server = await start(3301, { CACHE_SURROGATE_KEYS: 'on', CACHE_STALE_NO_CDN: 'on' })
      // Warm up: the cache handler loads during the first request (boot gap,
      // tested below).
      await get(`${server.base}/skey/isr?warm=1`)
    })

    afterAll(() => stop(server))

    it('puts an ISR page’s implicit tags in Surrogate-Key (S1-S3)', async () => {
      const keys = keysOf(await get(`${server.base}/skey/isr`))
      expect(keys).toEqual(expect.arrayContaining(['_N_T_/skey/isr', '_N_T_/skey/isr/page', '_N_T_/layout']))
    })

    it('sends no Surrogate-Key on a response the CDN cannot cache', async () => {
      const response = await get(`${server.base}/skey/dynamic`)
      expect(response.headers.get('cache-control')).toMatch(/private|no-store|no-cache/)
      expect(response.headers.get('surrogate-key')).toBeNull()
    })

    it('tags a page on its very first render (S6) and gives concurrent requests only their own tags (S4)', async () => {
      const ids = Array.from({ length: 20 }, (_, i) => `c${i}`)
      const responses = await Promise.all(ids.map((id) => get(`${server.base}/skey/item/${id}`)))
      responses.forEach((response, i) => {
        const items = keysOf(response).filter((key) => /^_N_T_\/skey\/item\/c\d+$/.test(key))
        expect(items).toEqual([`_N_T_/skey/item/${ids[i]}`])
      })
    })

    it('tags all 40 requests that share one render (S5)', async () => {
      const responses = await Promise.all(
        Array.from({ length: 40 }, (_, i) => get(`${server.base}/skey/item/shared?s5=${i}`))
      )
      const tagged = responses.filter((response) => keysOf(response).includes('_N_T_/skey/item/shared'))
      expect(tagged).toHaveLength(40)
    })

    it('puts a tag the app set in Surrogate-Key, on the first render and on a cache hit', async () => {
      const first = await get(`${server.base}/skey/tagged/a`)
      const hit = await get(`${server.base}/skey/tagged/a`)
      expect(keysOf(first)).toEqual(expect.arrayContaining(['skey-posts', '_N_T_/skey/tagged/a']))
      expect(hit.headers.get('x-nextjs-cache')).toBe('HIT')
      expect(keysOf(hit)).toEqual(expect.arrayContaining(['skey-posts', '_N_T_/skey/tagged/a']))
    })

    it('tags a Pages Router page and its data route with _N_T_<pathname>', async () => {
      const page = await fetch(`${server.base}/skey-pages`)
      // The build ID from the page itself, for its data route.
      const buildId = /"buildId":"([\w-]+)"/.exec(await page.text())?.[1]
      expect(keysOf(page)).toEqual(['_N_T_/skey-pages'])
      expect(buildId).toBeDefined()
      expect(keysOf(await get(`${server.base}/_next/data/${buildId}/skey-pages.json`))).toEqual(['_N_T_/skey-pages'])
    })

    it('keeps a stale response out of the CDN with CACHE_STALE_NO_CDN=on', async () => {
      await get(`${server.base}/skey/stale`)
      await sleep(1500)
      const response = await get(`${server.base}/skey/stale`)
      expect(response.headers.get('x-nextjs-cache')).toBe('STALE')
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    })

    it('leaves an optimized image cacheable with CACHE_STALE_NO_CDN=on', async () => {
      // Next 15 marks every optimized image STALE.
      for (let i = 0; i < 2; i++) {
        const response = await get(`${server.base}/_next/image?url=%2Fskey.png&w=64&q=75`)
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toMatch(/max-age=[1-9]/)
      }
    })
  })

  describe('with the switch off', () => {
    let server: Server

    beforeAll(async () => {
      server = await start(3302, { CACHE_SURROGATE_KEYS: 'off' })
      await get(`${server.base}/skey/isr?warm=1`)
    })

    afterAll(() => stop(server))

    it('sends no Surrogate-Key and leaves Cache-Control as Next set it', async () => {
      const response = await get(`${server.base}/skey/isr`)
      expect(response.headers.get('surrogate-key')).toBeNull()
      expect(response.headers.get('cache-control')).toMatch(/s-maxage=60/)
    })
  })

  // Keys mode on real Next: pages whose tags all go out as keys stay
  // cacheable, the rest are not stored.
  describe('with CACHE_PURGE_MODE=keys', () => {
    let server: Server

    const cacheControlOf = (response: Response) => response.headers.get('cache-control') ?? ''

    beforeAll(async () => {
      server = await start(3305, { CACHE_SURROGATE_KEYS: 'on', CACHE_PURGE_MODE: 'keys' })
      await get(`${server.base}/skey/isr?warm=1`)
    })

    afterAll(() => stop(server))

    it('keeps a prerendered ISR page cacheable, with its keys', async () => {
      const response = await get(`${server.base}/skey/isr`)
      expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
      expect(keysOf(response)).toContain('_N_T_/skey/isr')
    })

    it('keeps an on-demand page cacheable on its first render and on a cache hit', async () => {
      for (const expected of ['MISS', 'HIT']) {
        const response = await get(`${server.base}/skey/tagged/keys`)
        expect(response.headers.get('x-nextjs-cache')).toBe(expected)
        expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
        expect(keysOf(response)).toEqual(expect.arrayContaining(['skey-posts', '_N_T_/skey/tagged/keys']))
      }
    })

    it('keeps all 40 requests that share one render cacheable, with their keys', async () => {
      const responses = await Promise.all(
        Array.from({ length: 40 }, (_, i) => get(`${server.base}/skey/item/keys-shared?k=${i}`))
      )
      const cacheable = responses.filter(
        (response) =>
          /s-maxage=60/.test(cacheControlOf(response)) && keysOf(response).includes('_N_T_/skey/item/keys-shared')
      )
      expect(cacheable).toHaveLength(40)
    })

    it('keeps a Pages Router page cacheable, with its key', async () => {
      const response = await get(`${server.base}/skey-pages`)
      expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
      expect(keysOf(response)).toEqual(['_N_T_/skey-pages'])
    })

    it('leaves static files and optimized images cacheable, an image with only the build key', async () => {
      const page = await fetch(`${server.base}/skey/isr`)
      const asset = /\/_next\/static\/[^"']+\.js/.exec(await page.text())?.[0]
      expect(asset).toBeDefined()
      const expected: Record<string, string | null> = {
        [`${server.base}${asset}`]: null,
        [`${server.base}/_next/image?url=%2Fskey.png&w=64&q=75`]: expectedBuildKey(),
      }
      for (const [url, surrogateKey] of Object.entries(expected)) {
        const response = await get(url)
        expect(response.status).toBe(200)
        expect(cacheControlOf(response)).toMatch(/max-age=\d+/)
        expect(cacheControlOf(response)).not.toMatch(/no-store/)
        expect(response.headers.get('surrogate-key')).toBe(surrogateKey)
      }
    })

    it("gives each response the CDN can store this build's key, once", async () => {
      const page = await fetch(`${server.base}/skey-pages`)
      const buildId = /"buildId":"([\w-]+)"/.exec(await page.text())?.[1]
      expect(buildId).toBeDefined()
      for (const path of ['/skey/isr', '/skey-pages', `/_next/data/${buildId}/skey-pages.json`, '/skey-ssr', '/api/skey-rw/3']) {
        const response = await get(`${server.base}${path}`)
        expect(cacheControlOf(response)).toMatch(/s-maxage=\d+/)
        expect(buildKeysOf(response)).toEqual([expectedBuildKey()])
      }
      expect(buildKeysOf(await get(`${server.base}/skey/dynamic`))).toEqual([])
    })

    it('sends a page with a tag that cannot be a key as private, no-store', async () => {
      const response = await get(`${server.base}/skey/badtag`)
      expect(cacheControlOf(response)).toBe('private, no-store')
      expect(response.headers.get('surrogate-key')).toBeNull()
    })

    it('leaves a response the CDN cannot cache as Next set it', async () => {
      const response = await get(`${server.base}/skey/dynamic`)
      expect(cacheControlOf(response)).toMatch(/private|no-store|no-cache/)
      expect(response.headers.get('surrogate-key')).toBeNull()
    })

    it('gives dynamic responses that set their own s-maxage the keys of their URL and App Router route file', async () => {
      const page = await fetch(`${server.base}/skey-ssr`)
      const buildId = /"buildId":"([\w-]+)"/.exec(await page.text())?.[1]
      expect(buildId).toBeDefined()
      // A Pages Router page: Next gives its route file no tags.
      const ssrKeys = ['_N_T_/layout', '_N_T_/skey-ssr', '_N_T_/skey-ssr/layout', '_N_T_/skey-ssr/page']
      expect(cacheControlOf(page)).toMatch(/s-maxage=\d+/)
      expect(keysOf(page).sort()).toEqual(ssrKeys)
      const expected: Record<string, string[]> = {
        // An App Router route handler: its URL's keys and its route file's
        // /route tag.
        '/api/skey-dyn': [
          '_N_T_/api/layout',
          '_N_T_/api/skey-dyn',
          '_N_T_/api/skey-dyn/layout',
          '_N_T_/api/skey-dyn/page',
          '_N_T_/api/skey-dyn/route',
          '_N_T_/layout',
        ],
        '/api/skey-api': [
          '_N_T_/api/layout',
          '_N_T_/api/skey-api',
          '_N_T_/api/skey-api/layout',
          '_N_T_/api/skey-api/page',
          '_N_T_/layout',
        ],
        // A data route gets its page's keys, so revalidatePath('/skey-ssr')
        // reaches both.
        [`/_next/data/${buildId}/skey-ssr.json`]: ssrKeys,
      }
      for (const [path, keys] of Object.entries(expected)) {
        const response = await get(`${server.base}${path}`)
        expect(response.status).toBe(200)
        expect(cacheControlOf(response)).toMatch(/s-maxage=\d+/)
        expect(cacheControlOf(response)).not.toMatch(/no-store/)
        expect(keysOf(response).sort()).toEqual(keys)
      }
    })

    it('gives a route handler of a dynamic route its route file’s tags, so revalidatePath() of the route reaches it', async () => {
      const response = await get(`${server.base}/api/skey-rw/3`)
      expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
      expect(keysOf(response).sort()).toEqual(
        [
          '_N_T_/layout',
          '_N_T_/api/layout',
          '_N_T_/api/skey-rw/layout',
          '_N_T_/api/skey-rw/3/layout',
          '_N_T_/api/skey-rw/3',
          '_N_T_/api/skey-rw/3/page',
          '_N_T_/api/skey-rw/[id]/layout',
          '_N_T_/api/skey-rw/[id]/route',
        ].sort()
      )
    })

    // Rewrites in next.config and middleware. Next.js says to call
    // revalidatePath() with the destination.
    it('gives a cached page reached through a rewrite the destination’s keys, from its cache entry', async () => {
      for (const path of ['/skey-alias/isr', '/skey-mw/isr']) {
        const response = await get(`${server.base}${path}`)
        expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
        expect(keysOf(response)).toContain('_N_T_/skey/isr')
        expect(keysOf(response).some((key) => key.includes('skey-alias') || key.includes('skey-mw'))).toBe(false)
      }
    })

    // Next 15 does not record the destination path of a rewrite. Next 16
    // records the destination path.
    it('gives an untagged response reached through a rewrite the keys of the visitor’s URL, its route file, and on Next 16 its destination', async () => {
      const routeFile = ['_N_T_/api/skey-rw/[id]/layout', '_N_T_/api/skey-rw/[id]/route']
      const cases: Record<string, { destination: string; routeFile: string[] }> = {
        '/skey-alias/rw': { destination: '/api/skey-rw/7', routeFile },
        '/skey-mw/rw': { destination: '/api/skey-rw/7', routeFile },
        '/skey-alias/ssr': { destination: '/skey-ssr', routeFile: [] },
        '/skey-mw/ssr': { destination: '/skey-ssr', routeFile: [] },
      }
      for (const [path, expected] of Object.entries(cases)) {
        const response = await get(`${server.base}${path}`)
        expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
        const keys = keysOf(response)
        const own = ['_N_T_/layout', `_N_T_${path}`, `_N_T_${path}/layout`, `_N_T_${path}/page`]
        expect(keys).toEqual(expect.arrayContaining([...own, ...expected.routeFile]))
        const { destination } = expected
        const destinationKeys = [`_N_T_${destination}`, `_N_T_${destination}/layout`, `_N_T_${destination}/page`]
        if (nextMajor >= 16) {
          expect(keys).toEqual(expect.arrayContaining(destinationKeys))
        } else {
          expect(keys.filter((key) => destinationKeys.includes(key))).toEqual([])
        }
      }
    })

    it('keeps a Pages Router notFound and redirect cacheable, with the key for their own path', async () => {
      for (const path of ['/skey-gone/a', '/skey-moved/a']) {
        // Twice: the first request stores the entry, the second reads it.
        for (let i = 0; i < 2; i++) {
          const response = await fetch(`${server.base}${path}`, { redirect: 'manual' })
          await response.text()
          expect(response.status).toBe(path === '/skey-gone/a' ? 404 : 307)
          expect(cacheControlOf(response)).toMatch(/s-maxage=60/)
          expect(keysOf(response)).toContain(`_N_T_${path}`)
        }
      }
    })
  })

  // Without the preload, a request in flight while the handler loads has no
  // tags, so the request must not stay cacheable.
  describe('cold start without the preload, with CACHE_PURGE_MODE=keys', () => {
    let server: Server

    afterAll(() => stop(server))

    it('gives every request in flight its keys or private, no-store', async () => {
      server = await start(3306, { CACHE_SURROGATE_KEYS: 'on', CACHE_PURGE_MODE: 'keys' })
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => get(`${server.base}/skey/isr?boot=${i}`)))
      const purgeable = responses.filter(
        (response) =>
          keysOf(response).includes('_N_T_/skey/isr') || response.headers.get('cache-control') === 'private, no-store'
      )
      expect(purgeable).toHaveLength(10)
    })
  })

  // Control for S8: without the preload, requests in flight before Next loads
  // the handler go untagged. Next 15 only: Next loads the handler during the
  // first request. On Next 16 the gap is a race.
  const itOnNext15 = nextMajor === 15 ? it : it.skip

  describe('cold start without the preload', () => {
    let server: Server

    afterAll(() => stop(server))

    itOnNext15('leaves requests in flight while the server starts untagged', async () => {
      server = await start(3304, { CACHE_SURROGATE_KEYS: 'on' })
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => get(`${server.base}/skey/isr?boot=${i}`)))
      const tagged = responses.filter((response) => keysOf(response).includes('_N_T_/skey/isr'))
      expect(tagged.length).toBeLessThan(10)
    })
  })

  describe('cold start with the NODE_OPTIONS preload (S8)', () => {
    let server: Server

    afterAll(() => stop(server))

    it('tags all 10 requests in flight while the server starts', async () => {
      await fs.access(preload)
      server = await start(3303, { CACHE_SURROGATE_KEYS: 'on', NODE_OPTIONS: `--import ${preload}` })
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => get(`${server.base}/skey/isr?boot=${i}`)))
      const tagged = responses.filter((response) => keysOf(response).includes('_N_T_/skey/isr'))
      expect(tagged).toHaveLength(10)
    })
  })
})
