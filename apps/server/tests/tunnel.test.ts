import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { Logger } from '../src/logger.js'
import { createRemoteServer, type Config } from '../src/server.js'
import { TunnelAgent, parseLoopbackTarget, normalizeTunnelServerUrl } from '../src/tunnel-agent.js'
import { parseTunnelConfigFromEnv, type TunnelConfig } from '../src/tunnel.js'

const ACCOUNT = 'tunnel-owner@example.com'
const PASS = 'local-test-password'
const TUNNEL_SECRET = 'tunnel-secret-0123456789abcdef'
const PROXY_KEY = 'proxy-key-0123456789abcdef'
const MOCK_OPENCODE_PASS = 'opencode-mock-pass'
const MOCK_SESSION_TOKEN = 'session-token-issued-by-pair'

function basic(secret: string): string {
  return `Basic ${Buffer.from(`opencode:${secret}`).toString('base64')}`
}

const BASIC_OK = basic(MOCK_OPENCODE_PASS)

function rawBuffer(data: RawData | Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data as ArrayBuffer)
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

interface MockState {
  requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders }>
  wsUpgrades: Array<{ url: string; headers: IncomingHttpHeaders }>
  upstreamWsCloses: Array<{ code: number; reason: string }>
  sseFirstSent: boolean
  sseSecondSent: boolean
  sseAborted: boolean
  uploadAborted: boolean
  pairCode: string
  pairIssued: boolean
  pairConsumed: boolean
}

interface MockOpencode {
  server: Server
  port: number
  state: MockState
  close: () => Promise<void>
}

async function startMockOpencode(): Promise<MockOpencode> {
  const state: MockState = {
    requests: [],
    wsUpgrades: [],
    upstreamWsCloses: [],
    sseFirstSent: false,
    sseSecondSent: false,
    sseAborted: false,
    uploadAborted: false,
    pairCode: 'one-time-pair-code',
    pairIssued: false,
    pairConsumed: false,
  }
  const ptyWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols: Set<string>) => (protocols.has('opencode-pty') ? 'opencode-pty' : false),
  })
  const machineWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols: Set<string>) => (protocols.has('machine-link') ? 'machine-link' : false),
  })
  const wssClients = new Set<WebSocket>()

  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    state.requests.push({ method: req.method ?? '', url, headers: req.headers })
    const pathname = url.split('?')[0] ?? '/'
    if (
      req.method === 'OPTIONS'
      && typeof req.headers.origin === 'string'
      && req.headers['access-control-request-method']
    ) {
      const requestedHeaders = typeof req.headers['access-control-request-headers'] === 'string'
        ? req.headers['access-control-request-headers']
        : ''
      const headerTokens = requestedHeaders.split(',').map(token => token.trim().toLowerCase()).filter(Boolean)
      if (req.headers.origin === 'https://allowed.example' && !headerTokens.includes('x-dsh-proxy-key')) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': req.headers.origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': requestedHeaders,
        })
        res.end()
        return
      }
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'CORS preflight rejected' }))
      return
    }
    const auth = req.headers.authorization
    const authorized = auth === BASIC_OK || auth === basic(MOCK_SESSION_TOKEN)
    if (pathname.startsWith('/api/') && !authorized) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="opencode"',
        'Content-Type': 'application/json; charset=utf-8',
      })
      res.end(JSON.stringify({ error: 'Authentication required' }))
      return
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        ok: true,
        host: req.headers.host ?? null,
        origin: req.headers.origin ?? null,
        cookie: req.headers.cookie ?? null,
        custom: req.headers['x-opencode-test'] ?? null,
      }))
      return
    }
    if (req.method === 'GET' && pathname === '/api/cookies') {
      res.setHeader('Set-Cookie', [
        'dsh_session=management-cookie-leak; Path=/; HttpOnly',
        'oc_session=opencode-cookie-kept; Path=/',
        'DSH_SESSION=uppercase-leak; Path=/',
      ])
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && pathname === '/api/event-gzip') {
      const compressed = gzipSync(Buffer.from('data: hello\n\n', 'utf8'))
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      })
      res.end(compressed)
      return
    }
    if (req.method === 'GET' && pathname === '/api/error') {
      res.writeHead(418, { 'Content-Type': 'text/plain', 'X-OpenCode-Custom': 'teapot' })
      res.end('short and stout')
      return
    }
    if (req.method === 'POST' && pathname === '/api/upload') {
      const chunks: Buffer[] = []
      req.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      req.on('aborted', () => { state.uploadAborted = true })
      req.on('close', () => {
        if (!req.complete) state.uploadAborted = true
      })
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          bytes: body.length,
          sha256: createHash('sha256').update(body).digest('hex'),
        }))
      })
      return
    }
    if (req.method === 'POST' && pathname === '/api/pair') {
      state.pairIssued = true
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: state.pairCode }))
      return
    }
    if (req.method === 'GET' && pathname.startsWith('/auth/connect/')) {
      const code = decodeURIComponent(pathname.slice('/auth/connect/'.length))
      if (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html')) {
        res.writeHead(302, { Location: `/#pair=${encodeURIComponent(code)}` })
        res.end()
        return
      }
      if (!state.pairIssued || code !== state.pairCode || state.pairConsumed) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'invalid or consumed pair code' }))
        return
      }
      state.pairConsumed = true
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ token: MOCK_SESSION_TOKEN }))
      return
    }
    if (req.method === 'GET' && pathname === '/api/event') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      const first = setTimeout(() => {
        if (res.destroyed) return
        state.sseFirstSent = true
        res.write('data: first\n\n')
      }, 5)
      const second = setTimeout(() => {
        if (res.destroyed) return
        state.sseSecondSent = true
        res.write('data: second\n\n')
      }, 350)
      const heartbeat = setInterval(() => {
        if (!res.destroyed) res.write(': heartbeat\n\n')
      }, 2000)
      const cleanup = () => {
        clearTimeout(first)
        clearTimeout(second)
        clearInterval(heartbeat)
      }
      res.on('close', () => {
        cleanup()
        state.sseAborted = true
      })
      req.on('aborted', () => {
        cleanup()
        state.sseAborted = true
      })
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '/'
    state.wsUpgrades.push({ url, headers: req.headers })
    const pathname = url.split('?')[0] ?? '/'
    const auth = req.headers.authorization
    if (auth !== BASIC_OK) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (pathname.startsWith('/api/pty/')) {
      ptyWss.handleUpgrade(req, socket, head, ws => {
        wssClients.add(ws)
        ws.on('close', (code, reason) => {
          wssClients.delete(ws)
          state.upstreamWsCloses.push({ code, reason: reason.toString() })
        })
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            ws.send(rawBuffer(data), { binary: true })
            return
          }
          const text = rawBuffer(data).toString('utf8')
          if (text === 'close-me') {
            ws.close(4321, 'goodbye')
            return
          }
          ws.send(`echo:${text}`)
        })
      })
      return
    }
    if (pathname === '/api/experimental/machine/link') {
      machineWss.handleUpgrade(req, socket, head, ws => {
        wssClients.add(ws)
        ws.on('close', (code, reason) => {
          wssClients.delete(ws)
          state.upstreamWsCloses.push({ code, reason: reason.toString() })
        })
        ws.on('message', (data, isBinary) => {
          if (isBinary) ws.send(rawBuffer(data), { binary: true })
          else ws.send(`machine:${rawBuffer(data).toString('utf8')}`)
        })
      })
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    port,
    state,
    close: async () => {
      for (const ws of wssClients) ws.terminate()
      wssClients.clear()
      ptyWss.close()
      machineWss.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

interface RemoteHarness {
  app: ReturnType<typeof createRemoteServer>
  base: string
  port: number
  dir: string
  token: string
  closeApp: () => Promise<void>
  cleanup: () => Promise<void>
}

async function startRemote(options: {
  tunnel?: TunnelConfig
  port?: number
  logLevel?: Config['logLevel']
} = {}): Promise<RemoteHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'tunnel-server-'))
  const app = createRemoteServer({
    account: ACCOUNT,
    password: PASS,
    dataFile: join(dir, 'state.json'),
    publicUrl: 'http://localhost:8080',
    logLevel: options.logLevel ?? 'silent',
    ...(options.tunnel ? { tunnel: options.tunnel } : {}),
  })
  app.server.listen(options.port ?? 0, '127.0.0.1')
  await once(app.server, 'listening')
  const port = (app.server.address() as AddressInfo).port
  if (options.tunnel?.opencodePort !== undefined) await app.tunnel?.listen()
  const base = `http://127.0.0.1:${port}`
  const loginResponse = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ACCOUNT, password: PASS }),
  })
  expect(loginResponse.status).toBe(200)
  const loginData = await loginResponse.json() as { token: string }
  let appClosed = false
  let cleaned = false
  const closeApp = async () => {
    if (appClosed) return
    appClosed = true
    await app.close()
  }
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await closeApp().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
  onTestFinished(cleanup)
  return { app, base, port, dir, token: loginData.token, closeApp, cleanup }
}

function startAgent(
  serverBase: string,
  mockPort: number,
  options: { name?: string; secret?: string; target?: string; onStatus?: (state: string) => void } = {},
): { agent: TunnelAgent; connected: Promise<void> } {
  let resolveConnected!: () => void
  let rejectConnected!: (error: Error) => void
  const connected = new Promise<void>((resolve, reject) => {
    resolveConnected = resolve
    rejectConnected = reject
  })
  const timer = setTimeout(() => rejectConnected(new Error('tunnel agent did not connect in time')), 5000)
  timer.unref()
  const agent = new TunnelAgent({
    serverUrl: serverBase,
    secret: options.secret ?? TUNNEL_SECRET,
    service: 'opencode',
    target: options.target ?? `http://127.0.0.1:${mockPort}`,
    name: options.name ?? 'Test-PC',
    retryBaseMs: 50,
    retryMaxMs: 200,
    onStatus: (state) => {
      options.onStatus?.(state)
      if (state === 'connected') {
        clearTimeout(timer)
        resolveConnected()
      }
    },
  })
  agent.start()
  return { agent, connected }
}

function httpTo(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
}

function httpToChunked(
  port: number,
  path: string,
  options: { headers?: Record<string, string>; chunks: Buffer[]; chunkDelayMs?: number },
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: options.headers,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => {
        settled = true
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', error => {
      if (!settled) reject(error)
    })
    void (async () => {
      try {
        for (let index = 0; index < options.chunks.length; index += 1) {
          if (index > 0 && options.chunkDelayMs) {
            await new Promise(resolveDelay => setTimeout(resolveDelay, options.chunkDelayMs))
          }
          if (!req.destroyed) req.write(options.chunks[index]!)
        }
        if (!req.destroyed) req.end()
      } catch (error) {
        if (!settled) reject(error)
      }
    })()
  })
}

function probeTunnelHandshake(
  port: number,
  hello?: string | Buffer,
): Promise<{ status: number; closeCode?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/tunnel`)
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('tunnel probe timeout'))
    }, 4000)
    ws.once('open', () => {
      if (hello === undefined) {
        clearTimeout(timer)
        ws.terminate()
        resolve({ status: 101 })
        return
      }
      ws.send(hello)
      ws.once('close', code => {
        clearTimeout(timer)
        resolve({ status: 101, closeCode: code })
      })
    })
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      const status = res.statusCode ?? 0
      res.resume()
      ws.terminate()
      resolve({ status })
    })
    ws.once('error', () => { /* unexpected-response covers rejection */ })
  })
}

function openWebSocket(
  port: number,
  path: string,
  headers: Record<string, string>,
  protocols: string[] = [],
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws open timeout')) }, 4000)
    ws.once('open', () => { clearTimeout(timer); resolve(ws) })
    ws.once('error', error => { clearTimeout(timer); reject(error) })
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      res.resume()
      reject(new Error(`unexpected response ${res.statusCode}`))
    })
  })
}

function wsUpgradeStatus(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, [], { headers })
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws status timeout')) }, 4000)
    ws.once('open', () => { clearTimeout(timer); ws.terminate(); resolve(101) })
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      const status = res.statusCode ?? 0
      res.resume()
      ws.terminate()
      resolve(status)
    })
    ws.once('error', () => { /* unexpected-response covers rejection */ })
  })
}

function nextWsMessage(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws message timeout')), 4000)
    ws.once('message', (data, isBinary) => {
      clearTimeout(timer)
      resolve({ data: rawBuffer(data), isBinary })
    })
    ws.once('error', error => { clearTimeout(timer); reject(error) })
  })
}

function nextWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws close timeout')), 4000)
    ws.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString() })
    })
  })
}

async function waitForTunnelOnline(base: string, token: string, name?: string): Promise<void> {
  await expect.poll(async () => {
    const response = await fetch(`${base}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (response.status !== 200) return null
    const data = await response.json() as { items: Array<{ online: boolean; agentName: string | null }> }
    const item = data.items[0]
    return item && item.online && (!name || item.agentName === name) ? item.agentName : null
  }, { timeout: 4000, interval: 30 }).toBe(name ?? 'Test-PC')
}

describe('reverse tunnel gateway', () => {
  it('forwards HTTP GET/POST with Basic Auth, pair flow, preserved Host/Origin and large uploads', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Upload-PC' })
    onTestFinished(() => agent.stop())
    await connected
    await waitForTunnelOnline(remote.base, remote.token, 'Upload-PC')

    const proxyBase = `http://127.0.0.1:${opencodePort}`
    const info = await fetch(`${proxyBase}/api/info?x=1`, {
      headers: {
        Authorization: BASIC_OK,
        Origin: 'https://opencode.example.com',
        Cookie: 'oc_session=cookie-value',
        'X-OpenCode-Test': 'header-value',
      },
    })
    expect(info.status).toBe(200)
    const infoBody = await info.json() as Record<string, unknown>
    expect(infoBody).toMatchObject({
      ok: true,
      host: `127.0.0.1:${opencodePort}`,
      origin: 'https://opencode.example.com',
      cookie: 'oc_session=cookie-value',
      custom: 'header-value',
    })
    const firstRequest = mock.state.requests.at(-1)!
    expect(firstRequest.url).toBe('/api/info?x=1')
    expect(firstRequest.headers.host).toBe(`127.0.0.1:${opencodePort}`)
    expect(firstRequest.headers.origin).toBe('https://opencode.example.com')
    expect(firstRequest.headers.authorization).toBe(BASIC_OK)

    const unauthorized = await fetch(`${proxyBase}/api/info`)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('www-authenticate')).toContain('Basic')
    const unauthorizedBody = await unauthorized.json() as { error: string }
    expect(unauthorizedBody.error).toBe('Authentication required')

    const errorResponse = await fetch(`${proxyBase}/api/error`, { headers: { Authorization: BASIC_OK } })
    expect(errorResponse.status).toBe(418)
    expect(errorResponse.headers.get('x-opencode-custom')).toBe('teapot')
    expect(await errorResponse.text()).toBe('short and stout')

    const upload = randomBytes(300 * 1024)
    const uploadResponse = await fetch(`${proxyBase}/api/upload`, {
      method: 'POST',
      headers: { Authorization: BASIC_OK, 'Content-Type': 'application/octet-stream' },
      body: upload,
    })
    expect(uploadResponse.status).toBe(200)
    const uploadBody = await uploadResponse.json() as { bytes: number; sha256: string }
    expect(uploadBody.bytes).toBe(upload.length)
    expect(uploadBody.sha256).toBe(createHash('sha256').update(upload).digest('hex'))

    const pair = await fetch(`${proxyBase}/api/pair`, {
      method: 'POST',
      headers: { Authorization: BASIC_OK, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(pair.status).toBe(200)
    const pairBody = await pair.json() as { code: string }
    expect(pairBody.code).toBe(mock.state.pairCode)
    const connect = await fetch(`${proxyBase}/auth/connect/${pairBody.code}`)
    expect(connect.status).toBe(200)
    const connectBody = await connect.json() as { token: string }
    expect(connectBody.token).toBe(MOCK_SESSION_TOKEN)
    const tokenInfo = await fetch(`${proxyBase}/api/info`, {
      headers: { Authorization: basic(MOCK_SESSION_TOKEN) },
    })
    expect(tokenInfo.status).toBe(200)
    const replay = await fetch(`${proxyBase}/auth/connect/${pairBody.code}`)
    expect(replay.status).toBe(404)
  })

  it('streams SSE immediately without buffering and propagates client abort upstream', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'SSE-PC' })
    onTestFinished(() => agent.stop())
    await connected
    const controller = new AbortController()
    onTestFinished(() => controller.abort())
    const response = await fetch(`http://127.0.0.1:${opencodePort}/api/event`, {
      headers: { Authorization: BASIC_OK, Accept: 'text/event-stream' },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('cache-control')).toContain('no-cache')
    expect(response.headers.get('cache-control')).toContain('no-transform')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const started = Date.now()
    let text = ''
    while (!text.includes('data: first')) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    expect(text).toContain('data: first')
    expect(mock.state.sseSecondSent).toBe(false)
    expect(Date.now() - started).toBeLessThan(320)
    while (!text.includes('data: second')) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    expect(text).toContain('data: second')
    expect(mock.state.sseSecondSent).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    controller.abort()
    await expect.poll(() => mock.state.sseAborted, { timeout: 2000, interval: 25 }).toBe(true)
  })

  it('proxies WebSocket text/binary frames, subprotocols, custom headers and close codes', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'WS-PC' })
    onTestFinished(() => agent.stop())
    await connected

    const pty = await openWebSocket(opencodePort, '/api/pty/pty-1/connect?ticket=t1', {
      Authorization: BASIC_OK,
      Origin: 'https://opencode.example.com',
      Cookie: 'oc=1',
      'X-OpenCode-Test': 'ws-header',
    }, ['opencode-pty'])
    onTestFinished(() => pty.terminate())
    expect(pty.protocol).toBe('opencode-pty')
    const upgrade = mock.state.wsUpgrades.at(-1)!
    expect(upgrade.url).toBe('/api/pty/pty-1/connect?ticket=t1')
    expect(upgrade.headers.host).toBe(`127.0.0.1:${opencodePort}`)
    expect(upgrade.headers.origin).toBe('https://opencode.example.com')
    expect(upgrade.headers.authorization).toBe(BASIC_OK)
    expect(upgrade.headers.cookie).toBe('oc=1')
    expect(upgrade.headers['x-opencode-test']).toBe('ws-header')
    expect(upgrade.headers['sec-websocket-protocol']).toContain('opencode-pty')

    pty.send('hello-pty')
    const textReply = await nextWsMessage(pty)
    expect(textReply.isBinary).toBe(false)
    expect(textReply.data.toString('utf8')).toBe('echo:hello-pty')

    const binaryPayload = Buffer.from([1, 2, 3, 250])
    pty.send(binaryPayload, { binary: true })
    const binaryReply = await nextWsMessage(pty)
    expect(binaryReply.isBinary).toBe(true)
    expect(binaryReply.data.equals(binaryPayload)).toBe(true)

    const closePromise = nextWsClose(pty)
    pty.send('close-me')
    expect(await closePromise).toEqual({ code: 4321, reason: 'goodbye' })

    const machine = await openWebSocket(opencodePort, '/api/experimental/machine/link?location=test', {
      Authorization: BASIC_OK,
      Origin: 'https://opencode.example.com',
      'X-OpenCode-Browser-Ticket': 'browser-ticket-1',
    }, ['machine-link'])
    onTestFinished(() => machine.terminate())
    expect(machine.protocol).toBe('machine-link')
    const machineUpgrade = mock.state.wsUpgrades.at(-1)!
    expect(machineUpgrade.headers['x-opencode-browser-ticket']).toBe('browser-ticket-1')
    const machinePayload = Buffer.from([9, 8, 7, 6])
    machine.send(machinePayload, { binary: true })
    const machineReply = await nextWsMessage(machine)
    expect(machineReply.isBinary).toBe(true)
    expect(machineReply.data.equals(machinePayload)).toBe(true)
    machine.close(4200, 'client-bye')
    await expect.poll(() => mock.state.upstreamWsCloses.find(item => item.code === 4200), { timeout: 2000 })
      .toEqual({ code: 4200, reason: 'client-bye' })
  })

  it('routes by the OpenCode hostname and preserves original Host/Origin for HTTP and WebSocket', async () => {
    const mock = await startMockOpencode()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodeHost: 'opencode.example.com' },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Subdomain-PC' })
    onTestFinished(() => agent.stop())
    await connected
    await waitForTunnelOnline(remote.base, remote.token, 'Subdomain-PC')

    const statusResponse = await fetch(`${remote.base}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${remote.token}` },
    })
    const statusBody = await statusResponse.json() as { items: Array<Record<string, unknown>> }
    expect(statusBody.items[0]).toMatchObject({
      service: 'opencode',
      enabled: true,
      online: true,
      agentName: 'Subdomain-PC',
      publicUrl: 'http://opencode.example.com',
      proxyHeaderRequired: false,
      proxyHeaderName: null,
    })

    const httpResult = await httpTo(remote.port, '/api/info?via=host', {
      headers: {
        Host: 'opencode.example.com:8080',
        Origin: 'https://opencode.example.com',
        Authorization: BASIC_OK,
        'X-OpenCode-Test': 'host-route',
      },
    })
    expect(httpResult.status).toBe(200)
    const body = JSON.parse(httpResult.body.toString('utf8')) as Record<string, unknown>
    expect(body).toMatchObject({
      host: 'opencode.example.com:8080',
      origin: 'https://opencode.example.com',
      custom: 'host-route',
    })

    const ws = await openWebSocket(remote.port, '/api/pty/pty-host/connect?ticket=t-host', {
      Host: 'opencode.example.com:8080',
      Origin: 'https://opencode.example.com',
      Authorization: BASIC_OK,
      'X-OpenCode-Test': 'host-ws',
    }, ['opencode-pty'])
    onTestFinished(() => ws.terminate())
    expect(ws.protocol).toBe('opencode-pty')
    const upgrade = mock.state.wsUpgrades.at(-1)!
    expect(upgrade.headers.host).toBe('opencode.example.com:8080')
    expect(upgrade.headers.origin).toBe('https://opencode.example.com')
    expect(upgrade.headers['x-opencode-test']).toBe('host-ws')
    ws.send('host-hello')
    const reply = await nextWsMessage(ws)
    expect(reply.data.toString('utf8')).toBe('echo:host-hello')

    const health = await fetch(`${remote.base}/healthz`)
    expect(health.status).toBe(200)
    const evilOrigin = await fetch(`${remote.base}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${remote.token}`, Origin: 'https://evil.example' },
    })
    expect(evilOrigin.status).toBe(403)
  })

  it('enforces X-DSH-Proxy-Key on HTTP and WebSocket and strips it before upstream', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort, opencodeProxyKey: PROXY_KEY },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Proxy-PC' })
    onTestFinished(() => agent.stop())
    await connected

    const proxyBase = `http://127.0.0.1:${opencodePort}`
    const missing = await fetch(`${proxyBase}/api/info`, { headers: { Authorization: BASIC_OK } })
    expect(missing.status).toBe(401)
    expect(await missing.json()).toMatchObject({ error: { code: 'AUTH_INVALID' } })
    const wrong = await fetch(`${proxyBase}/api/info`, {
      headers: { Authorization: BASIC_OK, 'X-DSH-Proxy-Key': 'wrong-key' },
    })
    expect(wrong.status).toBe(403)
    expect(await wrong.json()).toMatchObject({ error: { code: 'AUTH_INVALID' } })
    const allowed = await fetch(`${proxyBase}/api/info`, {
      headers: { Authorization: BASIC_OK, 'X-DSH-Proxy-Key': PROXY_KEY },
    })
    expect(allowed.status).toBe(200)
    expect(mock.state.requests.at(-1)!.headers['x-dsh-proxy-key']).toBeUndefined()

    expect(await wsUpgradeStatus(opencodePort, '/api/pty/p/connect?ticket=t', { Authorization: BASIC_OK })).toBe(401)
    expect(await wsUpgradeStatus(opencodePort, '/api/pty/p/connect?ticket=t', {
      Authorization: BASIC_OK,
      'X-DSH-Proxy-Key': 'wrong-key',
    })).toBe(403)
    const ws = await openWebSocket(opencodePort, '/api/pty/p/connect?ticket=t', {
      Authorization: BASIC_OK,
      'X-DSH-Proxy-Key': PROXY_KEY,
    }, ['opencode-pty'])
    onTestFinished(() => ws.terminate())
    ws.send('proxy-hello')
    expect((await nextWsMessage(ws)).data.toString('utf8')).toBe('echo:proxy-hello')
    const upgrade = mock.state.wsUpgrades.at(-1)!
    expect(upgrade.headers['x-dsh-proxy-key']).toBeUndefined()

    const statusResponse = await fetch(`${remote.base}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${remote.token}` },
    })
    const statusData = await statusResponse.json()
    expect(statusData.items[0]).toMatchObject({
      proxyHeaderRequired: true,
      proxyHeaderName: 'X-DSH-Proxy-Key',
    })
    const serialized = JSON.stringify(statusData)
    expect(serialized).not.toContain(PROXY_KEY)
    expect(serialized).not.toContain(TUNNEL_SECRET)
  })

  it('returns 503 HOST_OFFLINE when no agent is connected', async () => {
    const opencodePort = await freePort()
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const proxyBase = `http://127.0.0.1:${opencodePort}`
    const httpOffline = await fetch(`${proxyBase}/api/info`, { headers: { Authorization: BASIC_OK } })
    expect(httpOffline.status).toBe(503)
    expect(await httpOffline.json()).toEqual({
      error: { code: 'HOST_OFFLINE', message: 'OpenCode tunnel agent is offline' },
    })
    expect(await wsUpgradeStatus(opencodePort, '/api/pty/x/connect', { Authorization: BASIC_OK })).toBe(503)
    const statusResponse = await fetch(`${remote.base}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${remote.token}` },
    })
    const statusData = await statusResponse.json() as { items: Array<Record<string, unknown>> }
    expect(statusData.items[0]).toEqual({
      service: 'opencode',
      enabled: true,
      online: false,
      agentName: null,
      connectedAt: null,
      publicUrl: `http://localhost:${opencodePort}`,
      proxyHeaderRequired: false,
      proxyHeaderName: null,
    })
  })

  it('replaces the old agent for the same service and rejects bad secrets without replacing', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const first = startAgent(remote.base, mock.port, { name: 'First-PC' })
    onTestFinished(() => first.agent.stop())
    await first.connected
    await waitForTunnelOnline(remote.base, remote.token, 'First-PC')
    const firstStopped = first.agent.wait()
    const second = startAgent(remote.base, mock.port, { name: 'Second-PC' })
    onTestFinished(() => second.agent.stop())
    await second.connected
    expect(await Promise.race([
      firstStopped,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('old agent was not replaced')), 3000)),
    ])).toMatchObject({ reason: 'replaced', code: 4003 })
    await waitForTunnelOnline(remote.base, remote.token, 'Second-PC')

    const bad = startAgent(remote.base, mock.port, { name: 'Bad-PC', secret: 'wrong-secret-0123456789' })
    onTestFinished(() => bad.agent.stop())
    // The bad-secret agent never connects; swallow the helper's timeout rejection so it is not unhandled.
    void bad.connected.catch(() => undefined)
    const badResult = await Promise.race([
      bad.agent.wait(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('bad secret not rejected')), 3000)),
    ])
    expect(badResult).toMatchObject({ reason: 'auth_failed', code: 4001 })
    await waitForTunnelOnline(remote.base, remote.token, 'Second-PC')
    const response = await fetch(`http://127.0.0.1:${opencodePort}/api/info`, {
      headers: { Authorization: BASIC_OK },
    })
    expect(response.status).toBe(200)
  })

  it('reconnects automatically with exponential backoff after the server restarts', async () => {
    const mock = await startMockOpencode()
    const mainPort = await freePort()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ port: mainPort, tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const states: string[] = []
    const { agent, connected } = startAgent(`http://127.0.0.1:${mainPort}`, mock.port, {
      name: 'Reconnect-PC',
      onStatus: state => states.push(state),
    })
    onTestFinished(() => agent.stop())
    await connected
    await waitForTunnelOnline(remote.base, remote.token, 'Reconnect-PC')
    await remote.closeApp()
    await expect.poll(() => agent.state, { timeout: 2000 }).not.toBe('connected')
    const fallback = await startRemote({ port: mainPort, tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    await waitForTunnelOnline(fallback.base, fallback.token, 'Reconnect-PC')
    expect(states).toContain('reconnecting')
    expect(states.at(-1)).toBe('connected')
    const response = await fetch(`http://127.0.0.1:${opencodePort}/api/info`, {
      headers: { Authorization: BASIC_OK },
    })
    expect(response.status).toBe(200)
  })

  it('validates tunnel configuration and rejects SSRF target URLs', async () => {
    expect(parseTunnelConfigFromEnv({}, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' })).toBeUndefined()
    expect(() => parseTunnelConfigFromEnv({
      DSH_SERVER_OPENCODE_PORT: '4097',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' })).toThrow(/DSH_SERVER_TUNNEL_SECRET/)
    expect(() => parseTunnelConfigFromEnv({
      DSH_SERVER_TUNNEL_SECRET: 'short-secret',
      DSH_SERVER_OPENCODE_HOST: 'opencode.example.com',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' })).toThrow(/DSH_SERVER_TUNNEL_SECRET/)
    expect(() => parseTunnelConfigFromEnv({
      DSH_SERVER_TUNNEL_SECRET: TUNNEL_SECRET,
      DSH_SERVER_OPENCODE_HOST: 'https://opencode.example.com/path',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' })).toThrow(/DSH_SERVER_OPENCODE_HOST/)
    expect(() => parseTunnelConfigFromEnv({
      DSH_SERVER_TUNNEL_SECRET: TUNNEL_SECRET,
      DSH_SERVER_OPENCODE_PORT: '70000',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' })).toThrow(/DSH_SERVER_OPENCODE_PORT/)
    const valid = parseTunnelConfigFromEnv({
      DSH_SERVER_TUNNEL_SECRET: TUNNEL_SECRET,
      DSH_SERVER_OPENCODE_PORT: '4097',
      DSH_SERVER_OPENCODE_BIND_HOST: '127.0.0.1',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '0.0.0.0' })
    expect(valid).toMatchObject({ secret: TUNNEL_SECRET, opencodePort: 4097, opencodeBindHost: '127.0.0.1' })

    const dir = mkdtempSync(join(tmpdir(), 'tunnel-invalid-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    expect(() => createRemoteServer({
      account: ACCOUNT,
      password: PASS,
      dataFile: join(dir, 'state.json'),
      publicUrl: 'http://localhost:8080',
      tunnel: { secret: 'short', opencodePort: 4097 },
    })).toThrow(/DSH_SERVER_TUNNEL_SECRET/)
    try {
      createRemoteServer({
        account: ACCOUNT,
        password: PASS,
        dataFile: join(dir, 'state.json'),
        publicUrl: 'http://localhost:8080',
        tunnel: { secret: 'short', opencodePort: 4097 },
      })
    } catch (error) {
      expect(String(error)).not.toContain('short')
    }

    for (const target of [
      'http://192.168.1.20:4096',
      'http://10.0.0.5:4096',
      'https://127.0.0.1:4096',
      'http://example.com:4096',
      'http://127.0.0.1.evil.test:4096',
      'http://127.0.0.1:4096/some/path',
      'http://127.0.0.1:4096?x=1',
      'ws://127.0.0.1:4096',
    ]) {
      expect(() => parseLoopbackTarget(target)).toThrow(/loopback|origin|http:/)
    }
    expect(parseLoopbackTarget('http://127.0.0.1:4096')).toMatchObject({ port: 4096, connectHost: '127.0.0.1' })
    expect(parseLoopbackTarget('http://localhost:4096')).toMatchObject({ port: 4096, connectHost: '127.0.0.1' })
    expect(parseLoopbackTarget('http://[::1]:4096')).toMatchObject({ port: 4096, connectHost: '::1' })
    expect(() => new TunnelAgent({
      serverUrl: 'http://127.0.0.1:8080',
      secret: TUNNEL_SECRET,
      target: 'http://192.168.1.20:4096',
    })).toThrow(/loopback/)
    expect(normalizeTunnelServerUrl('http://localhost:8080/some/path?x=1#frag'))
      .toBe('ws://localhost:8080/ws/v1/tunnel')
    expect(normalizeTunnelServerUrl('https://remote.example.com')).toBe('wss://remote.example.com/ws/v1/tunnel')
  })

  it('protects GET /api/v1/account/tunnels with account auth and never exposes secrets', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort, opencodeProxyKey: PROXY_KEY, opencodePublicUrl: 'https://tunnel.example.com' },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Status-PC' })
    onTestFinished(() => agent.stop())
    await connected

    const unauth = await fetch(`${remote.base}/api/v1/account/tunnels`)
    expect(unauth.status).toBe(401)
    expect(await unauth.json()).toMatchObject({ error: { code: 'ACCOUNT_AUTH_REQUIRED' } })
    const badToken = await fetch(`${remote.base}/api/v1/account/tunnels`, {
      headers: { Authorization: 'Bearer not-a-session' },
    })
    expect(badToken.status).toBe(401)

    const response = await fetch(`${remote.base}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${remote.token}` },
    })
    expect(response.status).toBe(200)
    const data = await response.json() as { items: Array<Record<string, unknown>> }
    expect(data.items).toHaveLength(1)
    expect(data.items[0]).toMatchObject({
      service: 'opencode',
      enabled: true,
      online: true,
      agentName: 'Status-PC',
      publicUrl: 'https://tunnel.example.com',
      proxyHeaderRequired: true,
      proxyHeaderName: 'X-DSH-Proxy-Key',
    })
    expect(typeof data.items[0]!.connectedAt).toBe('number')
    expect(data.items[0]).not.toHaveProperty('secret')
    expect(data.items[0]).not.toHaveProperty('proxyKey')
    expect(data.items[0]).not.toHaveProperty('tunnelSecret')
    const serialized = JSON.stringify(data)
    expect(serialized).not.toContain(TUNNEL_SECRET)
    expect(serialized).not.toContain(PROXY_KEY)

    const plainDir = mkdtempSync(join(tmpdir(), 'tunnel-disabled-'))
    onTestFinished(() => rmSync(plainDir, { recursive: true, force: true }))
    const disabledApp = createRemoteServer({
      account: ACCOUNT,
      password: PASS,
      dataFile: join(plainDir, 'state.json'),
      publicUrl: 'http://localhost:8080',
      logLevel: 'silent',
    })
    disabledApp.server.listen(0, '127.0.0.1')
    await once(disabledApp.server, 'listening')
    onTestFinished(() => disabledApp.close().catch(() => undefined))
    const disabledPort = (disabledApp.server.address() as AddressInfo).port
    const disabledBase = `http://127.0.0.1:${disabledPort}`
    const login = await fetch(`${disabledBase}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ACCOUNT, password: PASS }),
    })
    const loginData = await login.json() as { token: string }
    const disabled = await fetch(`${disabledBase}/api/v1/account/tunnels`, {
      headers: { Authorization: `Bearer ${loginData.token}` },
    })
    expect(await disabled.json()).toEqual({
      items: [{
        service: 'opencode',
        enabled: false,
        online: false,
        agentName: null,
        connectedAt: null,
        publicUrl: null,
        proxyHeaderRequired: false,
        proxyHeaderName: null,
      }],
    })
  })

  it('redacts tunnel secrets, proxy keys and payloads from logs and preserves management API guards', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const logs: string[] = []
    const spyInfo = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const spyWarn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const spyError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    onTestFinished(() => { spyInfo.mockRestore(); spyWarn.mockRestore(); spyError.mockRestore() })
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort, opencodeProxyKey: PROXY_KEY },
      logLevel: 'info',
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Log-PC' })
    onTestFinished(() => agent.stop())
    await connected
    const bodyMarker = 'BODY-MARKER-CANARY-123456'
    const upload = Buffer.from(bodyMarker)
    const response = await fetch(`http://127.0.0.1:${opencodePort}/api/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from('opencode:super-secret-basic-value').toString('base64')}`,
        'X-DSH-Proxy-Key': PROXY_KEY,
        'Content-Type': 'application/octet-stream',
      },
      body: upload,
    })
    expect(response.status).toBe(401)
    const rejected = await fetch(`http://127.0.0.1:${opencodePort}/api/info`)
    expect(rejected.status).toBe(401)
    const ok = await fetch(`http://127.0.0.1:${opencodePort}/api/info`, {
      headers: { Authorization: BASIC_OK, 'X-DSH-Proxy-Key': PROXY_KEY, Origin: 'https://client.example' },
    })
    expect(ok.status).toBe(200)
    await waitForTunnelOnline(remote.base, remote.token, 'Log-PC')
    await remote.closeApp()
    await agent.stop()
    const joined = logs.join('\n')
    expect(joined).toContain('tunnel_connected')
    expect(joined).not.toContain(TUNNEL_SECRET)
    expect(joined).not.toContain(PROXY_KEY)
    expect(joined).not.toContain('super-secret-basic-value')
    expect(joined).not.toContain(Buffer.from('opencode:super-secret-basic-value').toString('base64'))
    expect(joined).not.toContain(bodyMarker)
    expect(joined).not.toContain('oc_session')
  })

  it('keeps management API auth, Origin, CSP and 16 KiB body limits intact and closes gracefully', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Close-PC' })
    onTestFinished(() => agent.stop())
    await connected
    await waitForTunnelOnline(remote.base, remote.token, 'Close-PC')

    const health = await fetch(`${remote.base}/healthz`)
    expect(health.status).toBe(200)
    expect(health.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(health.headers.get('cache-control')).toBe('no-store')
    const evilOrigin = await fetch(`${remote.base}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${remote.token}`, Origin: 'https://evil.example' },
    })
    expect(evilOrigin.status).toBe(403)
    expect(await evilOrigin.json()).toMatchObject({ error: { code: 'AUTH_INVALID' } })
    const oversized = await fetch(`${remote.base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ACCOUNT, password: PASS, pad: 'x'.repeat(20_000) }),
    })
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toMatchObject({ error: { code: 'FRAME_TOO_LARGE' } })

    const openStream = await fetch(`http://127.0.0.1:${opencodePort}/api/event`, {
      headers: { Authorization: BASIC_OK },
    })
    expect(openStream.status).toBe(200)
    const reader = openStream.body!.getReader()
    await reader.read()
    const closeStarted = Date.now()
    await remote.closeApp()
    expect(Date.now() - closeStarted).toBeLessThan(2500)
    await reader.cancel().catch(() => undefined)
    await expect(fetch(`http://127.0.0.1:${opencodePort}/api/info`, {
      headers: { Authorization: BASIC_OK },
    })).rejects.toThrow()
    await agent.stop()
  })

  it('allows CORS preflight without a proxy key and restores the allow-header for allowed origins', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort, opencodeProxyKey: PROXY_KEY },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'CORS-PC' })
    onTestFinished(() => agent.stop())
    await connected
    const proxyBase = `http://127.0.0.1:${opencodePort}`

    const preflight = await fetch(`${proxyBase}/api/info`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://allowed.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization, X-DSH-Proxy-Key, content-type',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://allowed.example')
    const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? ''
    expect(allowHeaders.toLowerCase()).toContain('x-dsh-proxy-key')
    expect(allowHeaders.toLowerCase()).toContain('authorization')
    expect(allowHeaders.toLowerCase()).toContain('content-type')
    const upstreamPreflight = mock.state.requests.at(-1)!
    expect(upstreamPreflight.method).toBe('OPTIONS')
    const forwardedRequestHeaders = String(upstreamPreflight.headers['access-control-request-headers'] ?? '')
    expect(forwardedRequestHeaders.toLowerCase()).toContain('authorization')
    expect(forwardedRequestHeaders.toLowerCase()).not.toContain('x-dsh-proxy-key')

    const rejectedPreflight = await fetch(`${proxyBase}/api/info`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-dsh-proxy-key',
      },
    })
    expect(rejectedPreflight.status).toBe(403)
    expect(mock.state.requests.at(-1)!.headers['access-control-request-headers']).toBeUndefined()

    const plainOptions = await fetch(`${proxyBase}/api/info`, { method: 'OPTIONS' })
    expect(plainOptions.status).toBe(401)
    const optionsWithoutRequestMethod = await fetch(`${proxyBase}/api/info`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://allowed.example' },
    })
    expect(optionsWithoutRequestMethod.status).toBe(401)

    const normalGet = await fetch(`${proxyBase}/api/info`, {
      headers: { Authorization: BASIC_OK, 'X-DSH-Proxy-Key': PROXY_KEY },
    })
    expect(normalGet.status).toBe(200)
    expect(mock.state.requests.at(-1)!.headers['x-dsh-proxy-key']).toBeUndefined()
  })

  it('isolates dsh_session cookies in both directions for HTTP and WebSocket', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Cookie-PC' })
    onTestFinished(() => agent.stop())
    await connected
    const proxyBase = `http://127.0.0.1:${opencodePort}`

    const info = await fetch(`${proxyBase}/api/info`, {
      headers: {
        Authorization: BASIC_OK,
        Cookie: 'dsh_session=management-secret; oc_session=keep-me; dsh_session_extra=keep-extra',
      },
    })
    expect(info.status).toBe(200)
    expect(await info.json()).toMatchObject({
      cookie: 'oc_session=keep-me; dsh_session_extra=keep-extra',
    })

    const cookies = await httpTo(opencodePort, '/api/cookies', {
      headers: { Authorization: BASIC_OK },
    })
    expect(cookies.status).toBe(200)
    const setCookies = cookies.headers['set-cookie'] ?? []
    const joined = Array.isArray(setCookies) ? setCookies.join('\n') : setCookies
    expect(joined).toContain('oc_session=opencode-cookie-kept')
    expect(joined.toLowerCase()).not.toContain('dsh_session')

    const ws = await openWebSocket(opencodePort, '/api/pty/pty-cookie/connect?ticket=t1', {
      Authorization: BASIC_OK,
      Cookie: 'dsh_session=management-secret; oc_ws=keep-ws',
    }, ['opencode-pty'])
    onTestFinished(() => ws.terminate())
    const upgrade = mock.state.wsUpgrades.at(-1)!
    expect(upgrade.headers.cookie).toBe('oc_ws=keep-ws')
  })

  it('rejects a tunnel host that matches the management public hostname', () => {
    expect(() => parseTunnelConfigFromEnv({
      DSH_SERVER_TUNNEL_SECRET: TUNNEL_SECRET,
      DSH_SERVER_OPENCODE_HOST: 'LOCALHOST',
    }, { publicUrl: 'http://localhost:8080', defaultBindHost: '127.0.0.1' }))
      .toThrow(/DSH_SERVER_OPENCODE_HOST/)
    const dir = mkdtempSync(join(tmpdir(), 'tunnel-domain-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    expect(() => createRemoteServer({
      account: ACCOUNT,
      password: PASS,
      dataFile: join(dir, 'state.json'),
      publicUrl: 'http://localhost:8080',
      tunnel: { secret: TUNNEL_SECRET, opencodeHost: 'localhost' },
    })).toThrow(/DSH_SERVER_OPENCODE_HOST/)
  })

  it('hardens /ws/v1/tunnel with first-frame limit, pending cap, rate limit and no agent replacement', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Stable-PC' })
    onTestFinished(() => agent.stop())
    await connected
    await waitForTunnelOnline(remote.base, remote.token, 'Stable-PC')

    const oversizedHello = JSON.stringify({
      type: 'tunnel.hello',
      service: 'opencode',
      secret: TUNNEL_SECRET,
      name: 'x'.repeat(5000),
    })
    expect(await probeTunnelHandshake(remote.port, oversizedHello)).toEqual({ status: 101, closeCode: 4001 })
    await waitForTunnelOnline(remote.base, remote.token, 'Stable-PC')

    const wrongHello = JSON.stringify({
      type: 'tunnel.hello',
      service: 'opencode',
      secret: 'wrong-secret-for-test',
      name: 'Intruder',
    })
    expect(await probeTunnelHandshake(remote.port, wrongHello)).toEqual({ status: 101, closeCode: 4001 })
    await waitForTunnelOnline(remote.base, remote.token, 'Stable-PC')

    const pending = await Promise.all(Array.from({ length: 16 }, () => openWebSocket(remote.port, '/ws/v1/tunnel', {})))
    try {
      expect(await wsUpgradeStatus(remote.port, '/ws/v1/tunnel', {})).toBe(503)
    } finally {
      for (const socket of pending) socket.terminate()
    }
    await waitForTunnelOnline(remote.base, remote.token, 'Stable-PC')

    const rateLimitedRemote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort: await freePort() } })
    for (let i = 0; i < 30; i += 1) {
      const probe = await probeTunnelHandshake(rateLimitedRemote.port, wrongHello)
      expect(probe).toEqual({ status: 101, closeCode: 4001 })
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(await probeTunnelHandshake(rateLimitedRemote.port, wrongHello)).toEqual({ status: 429 })
  })

  it('returns 413 and aborts upstream for chunked uploads without Content-Length over the limit', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({
      tunnel: { secret: TUNNEL_SECRET, opencodePort, maxRequestBodyBytes: 1024 },
    })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'Limit-PC' })
    onTestFinished(() => agent.stop())
    await connected

    const response = await httpToChunked(opencodePort, '/api/upload', {
      headers: {
        Authorization: BASIC_OK,
        'Content-Type': 'application/octet-stream',
      },
      chunks: [Buffer.alloc(700, 1), Buffer.alloc(700, 2)],
      chunkDelayMs: 100,
    })
    expect(response.status).toBe(413)
    expect(JSON.parse(response.body.toString('utf8'))).toMatchObject({ error: { code: 'FRAME_TOO_LARGE' } })
    await expect.poll(() => mock.state.uploadAborted, { timeout: 2000, interval: 25 }).toBe(true)
  })

  it('preserves redirects, auth challenges, raw query strings, gzip SSE and Sec-Fetch headers verbatim', async () => {
    const mock = await startMockOpencode()
    const opencodePort = await freePort()
    onTestFinished(() => mock.close())
    const remote = await startRemote({ tunnel: { secret: TUNNEL_SECRET, opencodePort } })
    const { agent, connected } = startAgent(remote.base, mock.port, { name: 'PassThrough-PC' })
    onTestFinished(() => agent.stop())
    await connected

    const challenge = await httpTo(opencodePort, '/api/info', {})
    expect(challenge.status).toBe(401)
    expect(challenge.headers['www-authenticate']).toContain('Basic')

    const beforeRedirect = mock.state.requests.length
    const redirect = await httpTo(opencodePort, '/auth/connect/one-time-pair-code', {
      headers: { Accept: 'text/html' },
    })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.location).toBe('/#pair=one-time-pair-code')
    expect(mock.state.requests.length).toBe(beforeRedirect + 1)
    expect(mock.state.pairConsumed).toBe(false)

    const rawQuery = '/api/info?auth_token=encoded%2Bvalue%2Fwith%3Dchars&next=%2Ffoo'
    const info = await httpTo(opencodePort, rawQuery, { headers: { Authorization: BASIC_OK } })
    expect(info.status).toBe(200)
    expect(mock.state.requests.at(-1)!.url).toBe(rawQuery)

    const gzipResponse = await httpTo(opencodePort, '/api/event-gzip', {
      headers: {
        Authorization: BASIC_OK,
        'Accept-Encoding': 'gzip',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      },
    })
    expect(gzipResponse.status).toBe(200)
    expect(gzipResponse.headers['content-encoding']).toBe('gzip')
    expect(gzipResponse.headers['content-type']).toContain('text/event-stream')
    expect(gzipResponse.headers['cache-control']).toContain('no-transform')
    expect(gzipResponse.headers['x-accel-buffering']).toBe('no')
    expect(gunzipSync(gzipResponse.body).toString('utf8')).toBe('data: hello\n\n')
    const forwarded = mock.state.requests.at(-1)!
    expect(forwarded.headers['accept-encoding']).toBe('gzip')
    expect(forwarded.headers['sec-fetch-site']).toBe('same-origin')
    expect(forwarded.headers['sec-fetch-mode']).toBe('cors')
    expect(forwarded.headers['sec-fetch-dest']).toBe('empty')
  })

  it('rejects credentialed or non-root loopback targets, sanitizes agent names and redacts ticket-like logs', () => {
    for (const target of [
      'http://user:example-pw@127.0.0.1:4096',
      'http://user@127.0.0.1:4096',
      'http://127.0.0.1:4096#fragment',
    ]) {
      expect(() => parseLoopbackTarget(target)).toThrow(/credentials|path|query|fragment|loopback|origin/i)
    }
    expect(parseLoopbackTarget('http://localhost:4096')).toMatchObject({ port: 4096, connectHost: '127.0.0.1' })
    const agent = new TunnelAgent({
      serverUrl: 'http://127.0.0.1:8080',
      secret: TUNNEL_SECRET,
      name: `bad\u0000name\nwith\tcontrols-${'x'.repeat(100)}`,
    })
    expect(agent.name.startsWith('badnamewithcontrols-')).toBe(true)
    expect(agent.name).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(agent.name.length).toBeLessThanOrEqual(64)

    const lines: string[] = []
    const logger = new Logger('probe', 'debug', line => { lines.push(line) })
    logger.warn('probe_event', {
      url: '/api/pty/1/connect?ticket=TICKET-CANARY&auth_token=AUTH-TOKEN-CANARY',
      location: '/auth/connect/PAIR-CODE-CANARY',
      headers: {
        'x-opencode-browser-ticket': 'BROWSER-TICKET-CANARY',
        'x-opencode-browser-session': 'BROWSER-SESSION-CANARY',
        'x-opencode-browser-connection': 'BROWSER-CONNECTION-CANARY',
      },
      text: 'GET /auth/connect/TEXT-PAIR-CANARY?ticket=TEXT-TICKET-CANARY&auth_token=TEXT-AUTH-CANARY',
    })
    const joined = lines.join('\n')
    for (const canary of [
      'TICKET-CANARY',
      'AUTH-TOKEN-CANARY',
      'PAIR-CODE-CANARY',
      'BROWSER-TICKET-CANARY',
      'BROWSER-SESSION-CANARY',
      'BROWSER-CONNECTION-CANARY',
      'TEXT-PAIR-CANARY',
      'TEXT-TICKET-CANARY',
      'TEXT-AUTH-CANARY',
    ]) {
      expect(joined).not.toContain(canary)
    }
    expect(joined).toContain('[REDACTED]')
  })
})
