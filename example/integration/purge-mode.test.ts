/**
 * What reaches the purge endpoint in each CACHE_PURGE_MODE, in real
 * `next start` processes against a GCS emulator (fake-gcs-server in CI; runs
 * only with CACHE_GCS_API_ENDPOINT set). One process per mode, each with its
 * own bucket and its own purge endpoint. This suite runs as its own step in CI
 * because this suite builds the same app as the other suites, and two builds in
 * one directory can't run at once.
 */

import { spawn, type ChildProcess } from 'child_process'
import { readFileSync } from 'fs'
import * as http from 'http'
import * as path from 'path'

const endpoint = process.env.CACHE_GCS_API_ENDPOINT
const describeWithEmulator = endpoint ? describe : describe.skip

const MODES = ['paths', 'both', 'keys'] as const
type Mode = (typeof MODES)[number]
const PORTS: Record<Mode, number> = { paths: 3401, both: 3402, keys: 3403 }

const PURGE_PREFIX = '/rest/v0alpha1/cache'

// The app under test: example/ (Next 16) or fixtures/next15.
const nextMajor = Number(
  JSON.parse(readFileSync(path.join(process.cwd(), 'node_modules', 'next', 'package.json'), 'utf8')).version.split('.')[0]
)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Instance {
  base: string
  bucketName: string
  process: ChildProcess
  stub: http.Server
  /** `<method> <url>` of each request to the purge endpoint, in order. */
  requests: string[]
}

/** The purges an instance sent: decoded paths and keys, each as often as
 * sent, and full purges. */
function purgesOf(instance: Instance): { paths: string[]; keys: string[]; full: number } {
  const decode = (segment: string) => decodeURIComponent(decodeURIComponent(segment))
  const after = (marker: string) =>
    instance.requests
      .filter((request) => request.includes(marker))
      .map((request) => decode(request.slice(request.indexOf(marker) + marker.length)))
  return {
    // The wire form drops a path's leading slash (except for `/`).
    paths: after(`${PURGE_PREFIX}/paths/`).map((p) => (p.startsWith('/') ? p : `/${p}`)),
    keys: after(`${PURGE_PREFIX}/keys/`),
    full: instance.requests.filter((request) => request === `DELETE ${PURGE_PREFIX}`).length,
  }
}

const count = (values: string[], value: string) => values.filter((v) => v === value).length

async function waitFor(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(200)
  }
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url)
  await response.text()
  return response
}

function build(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'build'], { cwd: process.cwd(), stdio: 'inherit', env: process.env })
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Build failed with code ${code}`))))
  })
}

async function createBucket(name: string): Promise<void> {
  const created = await fetch(`${endpoint}/storage/v1/b?project=test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  if (!created.ok) throw new Error(`creating bucket ${name}: HTTP ${created.status}`)
}

async function startInstance(mode: Mode): Promise<Instance> {
  const bucketName = `purge-${mode}-${Date.now()}`
  await createBucket(bucketName)

  const requests: string[] = []
  const stub = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    CACHE_BUCKET: bucketName,
    OUTBOUND_PROXY_ENDPOINT: `127.0.0.1:${(stub.address() as { port: number }).port}`,
    CACHE_SURROGATE_KEYS: 'on',
    CACHE_PURGE_MODE: mode,
  }
  delete env.PANTHEON_ENVIRONMENT
  const next = require.resolve('next/dist/bin/next', { paths: [process.cwd()] })
  const child = spawn(process.execPath, [next, 'start', '-p', String(PORTS[mode])], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`next start for ${mode} timed out`)), 60_000)
    child.stdout!.on('data', (data) => {
      if (String(data).includes('Ready')) {
        clearTimeout(timeout)
        resolve()
      }
    })
    child.stderr!.on('data', (data) => console.error(`[next ${mode}]`, String(data)))
    child.on('error', reject)
  })
  return { base: `http://127.0.0.1:${PORTS[mode]}`, bucketName, process: child, stub, requests }
}

/** The cache keys tags.json lists for `tag`, as the instance last wrote it. */
async function tagsMapKeys(instance: Instance, tag: string): Promise<string[]> {
  const response = await fetch(
    `${endpoint}/storage/v1/b/${instance.bucketName}/o/${encodeURIComponent('cache/tags/tags.json')}?alt=media`
  )
  return response.ok ? ((await response.json())[tag] ?? []) : []
}

describeWithEmulator('CACHE_PURGE_MODE: what reaches the purge endpoint', () => {
  const instances = {} as Record<Mode, Instance>

  beforeAll(async () => {
    // Built without CACHE_BUCKET: the build writes nothing to the buckets.
    await build()
    for (const mode of MODES) {
      instances[mode] = await startInstance(mode)
    }
  }, 600_000)

  afterAll(async () => {
    for (const instance of Object.values(instances)) {
      instance.process.kill('SIGTERM')
      await new Promise((resolve) => instance.stub.close(resolve))
    }
  })

  describe.each(MODES)('%s', (mode) => {
    const instance = () => instances[mode]

    /** Clears the recorded requests, sends `revalidation`, and waits for the
     * second purge of `key`. */
    async function revalidate(query: string, key: string) {
      instance().requests.length = 0
      expect((await get(`${instance().base}/api/revalidate?${query}`)).status).toBe(200)
      await waitFor('the second purge', () => count(purgesOf(instance()).keys, key) >= 2)
      await sleep(1000)
      return purgesOf(instance())
    }

    it('purges an App Router page when it regenerates and is stored', async () => {
      const page = '/skey/stale' // revalidate = 1
      await get(`${instance().base}${page}`)
      await sleep(1500)
      // Stale: regenerated in the background, then stored.
      await get(`${instance().base}${page}`)
      await waitFor('the ISR purge', () => {
        const { paths, keys } = purgesOf(instance())
        return paths.includes(page) || keys.includes(`_N_T_${page}`)
      })
      await sleep(500)

      const { paths, keys } = purgesOf(instance())
      expect(paths.includes(page)).toBe(mode !== 'keys')
      expect(keys.includes(`_N_T_${page}`)).toBe(mode !== 'paths')
    })

    it('purges revalidatePath, and again once every instance has applied it', async () => {
      const page = '/skey/isr'
      await get(`${instance().base}${page}`)

      const { paths, keys, full } = await revalidate(`path=${page}`, `_N_T_${page}`)

      expect(count(keys, `_N_T_${page}`)).toBe(2)
      expect(count(paths, page)).toBe(mode === 'keys' ? 0 : 2)
      expect(full).toBe(0)
      if (mode === 'keys') {
        expect(paths).toEqual([])
      }
    })

    // On Next.js 15 the GCS handler answers 404 for this on-demand page
    // (generateStaticParams returning []), with this handler and with the
    // handler on main, so this case runs on Next.js 16 only.
    const itWithOnDemandPages = nextMajor >= 16 ? it : it.skip

    itWithOnDemandPages('purges revalidateTag of a tag the app set, and again once every instance has applied it', async () => {
      const page = '/skey/tagged/a'
      await get(`${instance().base}${page}`)
      // Revalidated only once tags.json lists the page and the write's own
      // check has run. After each write the handler reads the stored
      // revalidations and purges by path any page whose tag was revalidated
      // around when it was added (paths and both), so a revalidation stored
      // before that read is purged a third time, which is not what this test
      // counts. Keys mode makes no such purge and writes no tags.json, so the
      // test does not wait.
      if (mode !== 'keys') {
        await waitFor('tags.json to list the page', async () => (await tagsMapKeys(instance(), 'skey-posts')).length > 0)
        await sleep(1000)
      }

      const { paths, keys, full } = await revalidate('tag=skey-posts', 'skey-posts')

      expect(count(keys, 'skey-posts')).toBe(2)
      expect(count(paths, page)).toBe(mode === 'keys' ? 0 : 2)
      expect(full).toBe(0)
      if (mode === 'keys') {
        expect(paths).toEqual([])
      }
    })

    it("purges revalidatePath('/', 'layout'): the whole site, or in keys mode the _N_T_/layout key", async () => {
      const { paths, keys, full } = await revalidate('path=/&type=layout', '_N_T_/layout')

      expect(count(keys, '_N_T_/layout')).toBe(2)
      expect(full).toBe(mode === 'keys' ? 0 : 2)
      expect(paths).toEqual([])
    })
  })
})
