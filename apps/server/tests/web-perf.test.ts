import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { createRemoteServer } from '../src/server.js'

const account = 'owner@example.com'
const pass = 'test-password-12345'
const sourcePublicDir = fileURLToPath(new URL('../web/public/', import.meta.url))
const realPublicAssets = ['favicon.png', 'apple-touch-icon.png', 'icon.png', 'brand-whale.webp', 'landing-atmosphere.webp'] as const

interface RawResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

let dir: string
let publicDir: string
let app: ReturnType<typeof createRemoteServer>
let port: number

function buildIndexHtml(): string {
  const slots = Array.from({ length: 32 }, (_, index) =>
    `        <li data-slot="${index}"><span>Remote device slot ${index} placeholder content</span></li>`,
  )
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>DSH Remote</title>
    <link rel="icon" type="image/png" href="/favicon.png" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="stylesheet" href="/assets/index-test.css" />
  </head>
  <body>
    <div id="root">
      <main>
        <h1>DSH Remote</h1>
        <ul>
${slots.join('\n')}
        </ul>
      </main>
    </div>
    <script type="module" src="/assets/index-test.js"></script>
  </body>
</html>
`
}

function buildMainJs(): string {
  const rows = Array.from({ length: 160 }, (_, index) =>
    `export const entry${index} = { id: ${index}, label: 'remote-device-entry-${index}', retry: ${index % 7}, note: 'self-contained static asset bundle used by the web performance test' };`,
  )
  return `${rows.join('\n')}\n`
}

function buildMainCss(): string {
  const rules = Array.from({ length: 96 }, (_, index) =>
    `.entry-${index} { display: flex; align-items: center; gap: ${index % 12}px; padding: ${index % 16}px; color: #1f2937; background-color: #ffffff; }`,
  )
  return `${rules.join('\n')}\n`
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-web-perf-'))
  publicDir = join(dir, 'public')
  mkdirSync(join(publicDir, 'assets'), { recursive: true })
  writeFileSync(join(publicDir, 'index.html'), buildIndexHtml())
  writeFileSync(join(publicDir, 'assets', 'index-test.js'), buildMainJs())
  writeFileSync(join(publicDir, 'assets', 'index-test.css'), buildMainCss())
  for (const name of realPublicAssets) {
    copyFileSync(join(sourcePublicDir, name), join(publicDir, name))
  }
  app = createRemoteServer({
    account,
    password: pass,
    dataFile: join(dir, 'state.json'),
    publicUrl: 'http://localhost:8080',
    publicDir,
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  port = (app.server.address() as { port: number }).port
})

afterAll(async () => {
  await app?.close().catch(() => undefined)
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function rawRequest(path: string, options: { method?: string; headers?: Record<string, string> } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
    })
    req.on('error', reject)
    req.end()
  })
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value.join(', ') : value
}

function indexHtml(): Buffer {
  return readFileSync(join(publicDir, 'index.html'))
}

function mainJsPath(): string {
  const match = /src="(\/assets\/[^"]+\.js)"/u.exec(indexHtml().toString('utf8'))
  if (!match) throw new Error('missing main JS asset in test index.html')
  return match[1]!
}

function assetBytes(path: string): Buffer {
  return readFileSync(join(publicDir, path.slice(1)))
}

describe('web static asset performance and cache boundaries', () => {
  it('serves Brotli when Accept-Encoding allows br and gzip', async () => {
    const path = mainJsPath()
    const original = assetBytes(path)
    const response = await rawRequest(path, { headers: { 'Accept-Encoding': 'br, gzip' } })
    expect(response.status).toBe(200)
    expect(headerValue(response.headers, 'content-encoding')).toBe('br')
    expect(headerValue(response.headers, 'vary')).toMatch(/Accept-Encoding/i)
    expect(headerValue(response.headers, 'etag')).toMatch(/^"[0-9a-f]{16}-br"$/u)
    expect(Number(headerValue(response.headers, 'content-length'))).toBe(response.body.length)
    expect(response.body.length).toBeLessThan(original.length)
    expect(brotliDecompressSync(response.body).equals(original)).toBe(true)
  })

  it('serves gzip when requested and follows q-value rejection', async () => {
    const path = mainJsPath()
    const original = assetBytes(path)
    const gzip = await rawRequest(path, { headers: { 'Accept-Encoding': 'gzip' } })
    expect(gzip.status).toBe(200)
    expect(headerValue(gzip.headers, 'content-encoding')).toBe('gzip')
    expect(headerValue(gzip.headers, 'etag')).toMatch(/^"[0-9a-f]{16}-gz"$/u)
    expect(gunzipSync(gzip.body).equals(original)).toBe(true)

    const fallback = await rawRequest(path, { headers: { 'Accept-Encoding': 'br;q=0, gzip' } })
    expect(fallback.status).toBe(200)
    expect(headerValue(fallback.headers, 'content-encoding')).toBe('gzip')
    expect(gunzipSync(fallback.body).equals(original)).toBe(true)

    const higherQ = await rawRequest(path, { headers: { 'Accept-Encoding': 'gzip;q=0.5, br;q=1' } })
    expect(headerValue(higherQ.headers, 'content-encoding')).toBe('br')
  })

  it('returns identity bytes without Content-Encoding when no encoding is accepted', async () => {
    const path = mainJsPath()
    const original = assetBytes(path)
    for (const headers of [{}, { 'Accept-Encoding': 'identity' }]) {
      const response = await rawRequest(path, { headers })
      expect(response.status).toBe(200)
      expect(headerValue(response.headers, 'content-encoding')).toBeUndefined()
      expect(headerValue(response.headers, 'etag')).toMatch(/^"[0-9a-f]{16}"$/u)
      expect(Number(headerValue(response.headers, 'content-length'))).toBe(original.length)
      expect(response.body.equals(original)).toBe(true)
    }
  })

  it('applies layered Cache-Control and shrinks root icons', async () => {
    const asset = await rawRequest(mainJsPath(), { headers: { 'Accept-Encoding': 'identity' } })
    expect(asset.status).toBe(200)
    expect(headerValue(asset.headers, 'cache-control')).toBe('public, max-age=31536000, immutable')

    const index = await rawRequest('/', { headers: { 'Accept-Encoding': 'identity' } })
    expect(index.status).toBe(200)
    expect(headerValue(index.headers, 'cache-control')).toBe('no-cache')
    expect(index.body.equals(indexHtml())).toBe(true)

    const iconSize = statSync(join(publicDir, 'icon.png')).size
    for (const [path, limit] of [['/favicon.png', 16 * 1024], ['/apple-touch-icon.png', 32 * 1024]] as const) {
      const icon = await rawRequest(path, { headers: { 'Accept-Encoding': 'br, gzip' } })
      expect(icon.status).toBe(200)
      expect(headerValue(icon.headers, 'content-type')).toBe('image/png')
      expect(headerValue(icon.headers, 'cache-control')).toBe('public, max-age=86400')
      expect(headerValue(icon.headers, 'content-encoding')).toBeUndefined()
      expect(icon.body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
      expect(icon.body.length).toBeLessThan(limit)
      expect(icon.body.length * 10).toBeLessThan(iconSize)
    }

    const legacyIcon = await rawRequest('/icon.png', { headers: { 'Accept-Encoding': 'identity' } })
    expect(legacyIcon.status).toBe(200)
    expect(headerValue(legacyIcon.headers, 'cache-control')).toBe('public, max-age=86400')
  })

  it('answers matching If-None-Match with 304 and empty body, isolated per encoding', async () => {
    const first = await rawRequest('/', { headers: { 'Accept-Encoding': 'br, gzip' } })
    const indexEtag = headerValue(first.headers, 'etag')!
    expect(indexEtag).toMatch(/^"[0-9a-f]{16}-br"$/u)
    for (const ifNoneMatch of [indexEtag, `"other", ${indexEtag}`, '*', `W/${indexEtag}`]) {
      const notModified = await rawRequest('/', {
        headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': ifNoneMatch },
      })
      expect(notModified.status).toBe(304)
      expect(notModified.body.length).toBe(0)
      expect(headerValue(notModified.headers, 'etag')).toBe(indexEtag)
      expect(headerValue(notModified.headers, 'cache-control')).toBe('no-cache')
      expect(headerValue(notModified.headers, 'vary')).toMatch(/Accept-Encoding/i)
    }

    const assetPath = mainJsPath()
    const assetFirst = await rawRequest(assetPath, { headers: { 'Accept-Encoding': 'gzip' } })
    const gzipEtag = headerValue(assetFirst.headers, 'etag')!
    const assetNotModified = await rawRequest(assetPath, {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': gzipEtag },
    })
    expect(assetNotModified.status).toBe(304)
    expect(assetNotModified.body.length).toBe(0)
    expect(headerValue(assetNotModified.headers, 'cache-control')).toBe('public, max-age=31536000, immutable')

    const brResponse = await rawRequest(assetPath, { headers: { 'Accept-Encoding': 'br' } })
    const brEtag = headerValue(brResponse.headers, 'etag')!
    expect(brEtag).not.toBe(gzipEtag)
    const crossEncoding = await rawRequest(assetPath, {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': brEtag },
    })
    expect(crossEncoding.status).toBe(200)
    expect(headerValue(crossEncoding.headers, 'content-encoding')).toBe('gzip')
    expect(headerValue(crossEncoding.headers, 'etag')).toBe(gzipEtag)
  })

  it('supports HEAD for static assets with matching headers and no body', async () => {
    const path = mainJsPath()
    const get = await rawRequest(path, { headers: { 'Accept-Encoding': 'gzip' } })
    const head = await rawRequest(path, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } })
    expect(head.status).toBe(200)
    expect(head.body.length).toBe(0)
    expect(headerValue(head.headers, 'content-encoding')).toBe('gzip')
    expect(Number(headerValue(head.headers, 'content-length'))).toBe(get.body.length)
    expect(headerValue(head.headers, 'etag')).toBe(headerValue(get.headers, 'etag'))

    const indexHead = await rawRequest('/', { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } })
    expect(indexHead.status).toBe(200)
    expect(indexHead.body.length).toBe(0)
    expect(Number(headerValue(indexHead.headers, 'content-length'))).toBe(indexHtml().length)
  })

  it('keeps API and /pair responses no-store without compression', async () => {
    const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: account, password: pass }),
    })
    expect(login.status).toBe(200)
    const cookie = /dsh_session=([A-Za-z0-9_-]+)/u.exec(login.headers.get('set-cookie') ?? '')?.[1]
    expect(cookie).toBeTruthy()

    const cases: Array<{ path: string; headers: Record<string, string>; status: number }> = [
      { path: '/api/v1/auth/me', headers: { 'Accept-Encoding': 'br, gzip', Cookie: `dsh_session=${cookie}` }, status: 200 },
      { path: '/api/v1/auth/oauth/providers', headers: { 'Accept-Encoding': 'br, gzip' }, status: 200 },
      { path: '/pair', headers: { 'Accept-Encoding': 'br, gzip' }, status: 200 },
    ]
    for (const entry of cases) {
      const response = await rawRequest(entry.path, { headers: entry.headers })
      expect(response.status).toBe(entry.status)
      expect(headerValue(response.headers, 'cache-control')).toBe('no-store')
      expect(headerValue(response.headers, 'content-encoding')).toBeUndefined()
    }

    const me = await rawRequest('/api/v1/auth/me', {
      headers: { 'Accept-Encoding': 'br, gzip', Cookie: `dsh_session=${cookie}` },
    })
    expect(JSON.parse(me.body.toString('utf8'))).toMatchObject({ account, isAdmin: false })

    const pair = await rawRequest('/pair', { headers: { 'Accept-Encoding': 'br, gzip' } })
    expect(headerValue(pair.headers, 'content-type')).toMatch(/^text\/html/u)
    expect(pair.body.toString('utf8')).toContain('<!doctype html>')
  })
})
