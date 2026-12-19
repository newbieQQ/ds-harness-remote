import { createHash, createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { createRemoteServer } from '../src/server.js'
import { isPublicAdminPath, normalizeOpenTunnelConfig, parseOpenTunnelConfigFromEnv } from '../src/opentunnel.js'
import { redactSensitive } from '../src/logger.js'

const ACCOUNT = 'ot-owner@example.com'
const PASS = 'local-test-password-123456'
const ADMIN_TOKEN = 'local-admin-token-for-test'
const UPSTREAM_TOKEN = 'upstream-plaintext-token-should-not-leak'
const CSR_SECRET = 'CSR-PRIVATE-MARKER'
const TOKEN_HASH = 'a'.repeat(64)
const HOST = 'ot.example.test'
const PUBLIC_HOST = 'dsh.example.test'

interface MockUpstream {
  port: number
  requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }>
  wsHeaders: Array<{ url: string; headers: IncomingHttpHeaders; protocol: string }>
  upstreamSockets: WebSocket[]
  close: () => Promise<void>
}

async function startUpstream(): Promise<MockUpstream> {
  const requests: MockUpstream['requests'] = []
  const wsHeaders: MockUpstream['wsHeaders'] = []
  const upstreamSockets: WebSocket[] = []
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    autoPong: false,
    handleProtocols: protocols => (protocols.has('opentunnel') ? 'opentunnel' : false),
  })
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      const url = req.url ?? '/'
      if (url === '/api/admin/stats') {
        if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tunnels: 1, deleted: 0, bridges_attached: 0, tunnel_connections: 2, jobs_pending: 0, jobs_failed: 0 }))
        return
      }
      if (url === '/api/admin/export') {
        if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          version: 1,
          records: [{
            record: {
              id: 'tunnel123456',
              hostname: `tunnel123456.ot.example.com`,
              state: 'offline',
              tokenHash: TOKEN_HASH,
              certificateCsr: CSR_SECRET,
              createdAt: '2026-12-19T00:00:00.000Z',
              certificate: { id: 'cert_1', state: { type: 'ready', certificate: 'CERT-SECRET', chain: 'CHAIN-SECRET', expiry: '2027-03-19T00:00:00.000Z' } },
            },
          }],
        }))
        return
      }
      if (req.method === 'POST' && url === '/api/tunnel') {
        res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': ['dsh_session=upstream-leak; Path=/', 'oc_session=kept; Path=/'] })
        res.end(JSON.stringify({ tunnel: { id: 'newtunnel123', hostname: 'newtunnel123.ot.example.com' }, token: UPSTREAM_TOKEN }))
        return
      }
      if (url.startsWith('/api/tunnel/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, cookie: req.headers.cookie ?? null }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
    if (!offered.includes('opentunnel')) { socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'); return }
    wss.handleUpgrade(req, socket, head, ws => {
      upstreamSockets.push(ws); wsHeaders.push({ url: req.url ?? '', headers: req.headers, protocol: ws.protocol })
      ws.on('message', data => ws.send(data, { binary: (ws as any)._isBinary ?? false }))
      ws.on('error', () => undefined)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port, requests, wsHeaders, upstreamSockets,
    close: async () => {
      for (const ws of upstreamSockets) ws.terminate()
      wss.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function request(port: number, path: string, options: { host?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { ...(options.host ? { host: options.host } : {}), ...(options.headers ?? {}) } }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

const apps: ReturnType<typeof createRemoteServer>[] = []
const dirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const app of apps.splice(0)) await app.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(upstreamPort: number, existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'open-tunnel-'))
  if (!existingDir) dirs.push(dir)
  const app = createRemoteServer({
    account: ACCOUNT,
    password: PASS,
    dataFile: join(dir, 'state.json'),
    publicUrl: `http://${PUBLIC_HOST}:8080`,
    logLevel: 'debug',
    opentunnel: {
      host: HOST,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
      adminToken: ADMIN_TOKEN,
    },
  })
  apps.push(app)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const port = (app.server.address() as AddressInfo).port
  const login = await request(port, '/api/v1/auth/login', {
    host: `${PUBLIC_HOST}:8080`, method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080` },
    body: JSON.stringify({ email: ACCOUNT, password: PASS }),
  })
  expect(login.status).toBe(200)
  const cookie = /dsh_session=([A-Za-z0-9_-]+)/.exec(login.headers['set-cookie']?.[0] ?? '')?.[0] ?? ''
  return { app, port, dir, cookie, headers: { host: HOST, origin: 'http://ot.example.test' } }
}

describe('OpenTunnel gateway', () => {
  it('blocks /api/admin with case/slash/encoding normalization', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers } = await start(upstream.port)
      for (const path of ['/api/admin', '/api/admin/stats', '/API//Admin/export', '/api%2fadmin/stats', '/foo/../api/admin/stats']) {
        const response = await request(port, path, { host: HOST, method: 'POST' })
        expect(response.status, path).toBe(404)
      }
      expect(upstream.requests).toHaveLength(0)
      expect(isPublicAdminPath('/x/../API//Admin')).toBe(true)
      expect(isPublicAdminPath('/api/tunnel')).toBe(false)
    } finally { await upstream.close() }
  })

  it('gates POST /api/tunnel by temporary window and decrements uses', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers, cookie } = await start(upstream.port)
      const closed = await request(port, '/api/tunnel/', { ...headers, method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })
      expect(closed.status).toBe(403)
      expect(JSON.parse(closed.body).error.code).toBe('REGISTRATION_CLOSED')
      expect(upstream.requests).toHaveLength(0)
      const opened = await request(port, '/api/v1/account/opentunnel/registration', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie },
        body: JSON.stringify({ open: true, durationMinutes: 1, maxRegistrations: 2 }),
      })
      expect(opened.status).toBe(200)
      expect(JSON.parse(opened.body).registration.remainingUses).toBe(2)
      const first = await request(port, '/api/tunnel', { ...headers, method: 'POST', headers: { ...headers, 'content-type': 'application/json', cookie: 'dsh_session=leak; other=1' }, body: '{}' })
      expect(first.status).toBe(201)
      expect(first.body).toContain(UPSTREAM_TOKEN)
      expect(first.headers['set-cookie']?.some(value => value.startsWith('dsh_session='))).toBe(false)
      expect(first.headers['set-cookie']?.some(value => value.startsWith('oc_session='))).toBe(true)
      const forwarded = upstream.requests.find(entry => entry.url === '/api/tunnel')
      expect(forwarded?.headers.cookie).toBe('other=1')
      expect(forwarded?.headers['x-forwarded-for']).toBe('127.0.0.1')
      const second = await request(port, '/api/tunnel', { ...headers, method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })
      expect(second.status).toBe(201)
      const third = await request(port, '/api/tunnel', { ...headers, method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })
      expect(third.status).toBe(403)
    } finally { await upstream.close() }
  })

  it('proxies HTTP, redacts admin export, and persists disable/enable state', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers, cookie, dir } = await start(upstream.port)
      const status = await request(port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(status.status).toBe(200)
      expect(status.body).not.toContain(ADMIN_TOKEN)
      expect(status.body).not.toContain(TOKEN_HASH)
      expect(status.body).not.toContain(CSR_SECRET)
      expect(status.body).not.toContain('CERT-SECRET')
      expect(status.body).toContain('tunnel123456')
      const parsed = JSON.parse(status.body)
      expect(parsed.stats).toMatchObject({ available: true, tunnels: 1, tunnelConnections: 2 })
      expect(parsed.tunnels[0]).toMatchObject({
        id: 'tunnel123456', certExpiresAt: '2027-03-19T00:00:00.000Z', disabled: false, name: null, online: false,
      })

      const proxy = await request(port, '/api/tunnel/tunnel123456', { ...headers, headers: { ...headers, cookie: 'dsh_session=leak; oc=1' } })
      expect(proxy.status).toBe(200)
      expect(proxy.body).toContain('oc=1')
      expect(proxy.body).not.toContain('dsh_session')
      const disabled = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/disable', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie }, body: '{}',
      })
      expect(disabled.status).toBe(200)
      expect(JSON.parse(disabled.body)).toMatchObject({ disabled: true, activeBridges: 0 })
      const blocked = await request(port, '/api/tunnel/tunnel123456/certificate', { ...headers })
      expect(blocked.status).toBe(403)
      expect(JSON.parse(blocked.body).error.code).toBe('TUNNEL_DISABLED')
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      expect(state.disabledOpenTunnels.tunnel123456).toBeTypeOf('number')
      const enabled = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/enable', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie }, body: '{}',
      })
      expect(enabled.status).toBe(200)
      expect((await request(port, '/api/tunnel/tunnel123456', { ...headers })).status).toBe(200)
    } finally { await upstream.close() }
  })

  it('proxies WebSocket subprotocol/frames and kicks active bridges on disable', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers, cookie, dir } = await start(upstream.port)
      const open = new WebSocket(`ws://127.0.0.1:${port}/api/tunnel/tunnel123456/connect`, ['opentunnel'], { headers: { host: HOST, origin: 'http://ot.example.test', cookie: 'dsh_session=leak; oc=1' } })
      await once(open, 'open')
      expect(open.protocol).toBe('opentunnel')
      const received = new Promise<string>(resolve => open.once('message', data => resolve(Buffer.from(data as Buffer).toString('utf8'))))
      open.send('hello')
      expect(await received).toBe('hello')
      await vi.waitFor(() => expect(upstream.wsHeaders).toHaveLength(1))
      expect(upstream.wsHeaders[0]!.headers.cookie).toBe('oc=1')
      expect(upstream.wsHeaders[0]!.headers['cf-connecting-ip']).toBe('127.0.0.1')
      const liveStatus = await request(port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(JSON.parse(liveStatus.body).tunnels[0]).toMatchObject({ online: true, activeBridges: 1 })
      const closed = once(open, 'close')
      const disabled = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/disable', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie }, body: '{}',
      })
      expect(disabled.status).toBe(200)
      await closed
      const upgradeRejected = await request(port, '/api/tunnel/tunnel123456/connect', { host: HOST })
      expect(upgradeRejected.status).toBe(403)
      await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/enable', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie }, body: '{}',
      })
      expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).disabledOpenTunnels).toEqual({})
    } finally { await upstream.close() }
  })

  it('renames an OpenTunnel device and validates names', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers, cookie, dir } = await start(upstream.port)
      const accountHeaders = {
        host: `${PUBLIC_HOST}:8080`,
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie },
      }
      const renamed = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/name', {
        ...accountHeaders, method: 'POST', body: JSON.stringify({ name: '  Desk Mac  ' }),
      })
      expect(renamed.status).toBe(200)
      expect(JSON.parse(renamed.body)).toEqual({ id: 'tunnel123456', name: 'Desk Mac' })
      const status = await request(port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(JSON.parse(status.body).tunnels[0]).toMatchObject({ id: 'tunnel123456', name: 'Desk Mac' })
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      expect(state.openTunnelNames.tunnel123456).toBe('Desk Mac')

      for (const body of [
        JSON.stringify({ name: '   ' }),
        JSON.stringify({ name: 'x'.repeat(81) }),
        JSON.stringify({ name: 123 }),
        JSON.stringify({ name: 'ok', extra: true }),
      ]) {
        const invalid = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/name', {
          ...accountHeaders, method: 'POST', body,
        })
        expect(invalid.status, body).toBe(400)
      }
      expect((await request(port, '/api/v1/account/opentunnel/tunnels/bad_id/name', {
        ...accountHeaders, method: 'POST', body: JSON.stringify({ name: 'ok' }),
      })).status).toBe(400)

      const revoked = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456', {
        host: `${PUBLIC_HOST}:8080`, method: 'DELETE',
        headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(revoked.status).toBe(200)
      const renameRevoked = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/name', {
        ...accountHeaders, method: 'POST', body: JSON.stringify({ name: 'Late Name' }),
      })
      expect(renameRevoked.status).toBe(403)
      expect(JSON.parse(renameRevoked.body).error.code).toBe('DEVICE_REVOKED')
      expect((await request(port, '/api/tunnel/tunnel123456', { ...headers })).status).toBe(403)
    } finally { await upstream.close() }
  })

  it('permanently revokes a tunnel: kicks bridges, blocks HTTP/WS, hides it and persists across restart', async () => {
    const upstream = await startUpstream()
    try {
      const { port, headers, cookie, dir } = await start(upstream.port)
      const open = new WebSocket(`ws://127.0.0.1:${port}/api/tunnel/tunnel123456/connect`, ['opentunnel'], { headers: { host: HOST, origin: 'http://ot.example.test' } })
      await once(open, 'open')
      await vi.waitFor(() => expect(upstream.wsHeaders).toHaveLength(1))
      const closed = once(open, 'close')
      const revoked = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456', {
        host: `${PUBLIC_HOST}:8080`, method: 'DELETE',
        headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(revoked.status).toBe(200)
      expect(JSON.parse(revoked.body)).toEqual({ status: 'revoked', id: 'tunnel123456' })
      await closed

      const blockedHttp = await request(port, '/api/tunnel/tunnel123456/certificate', { ...headers })
      expect(blockedHttp.status).toBe(403)
      expect(JSON.parse(blockedHttp.body).error.code).toBe('TUNNEL_REVOKED')
      const blockedHttpConnect = await request(port, '/api/tunnel/tunnel123456/connect', { ...headers })
      expect(blockedHttpConnect.status).toBe(403)
      expect(JSON.parse(blockedHttpConnect.body).error.code).toBe('TUNNEL_REVOKED')
      await new Promise<void>((resolve, reject) => {
        const blockedWs = new WebSocket(`ws://127.0.0.1:${port}/api/tunnel/tunnel123456/connect`, ['opentunnel'], {
          headers: { host: HOST, origin: 'http://ot.example.test' },
        })
        blockedWs.once('open', () => { blockedWs.terminate(); reject(new Error('revoked tunnel upgraded')) })
        blockedWs.once('error', () => resolve())
      })

      const status = await request(port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie },
      })
      expect(JSON.parse(status.body).tunnels).toEqual([])
      const enable = await request(port, '/api/v1/account/opentunnel/tunnels/tunnel123456/enable', {
        host: `${PUBLIC_HOST}:8080`, method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${PUBLIC_HOST}:8080`, cookie }, body: '{}',
      })
      expect(enable.status).toBe(403)
      const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      expect(saved.revokedOpenTunnels.tunnel123456).toBeTypeOf('number')
      expect(saved.openTunnelNames.tunnel123456).toBeUndefined()

      const restarted = await start(upstream.port, dir)
      const restartedStatus = await request(restarted.port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie: restarted.cookie },
      })
      expect(JSON.parse(restartedStatus.body).tunnels).toEqual([])
      const restartedBlocked = await request(restarted.port, '/api/tunnel/tunnel123456', { ...restarted.headers })
      expect(restartedBlocked.status).toBe(403)
      expect(JSON.parse(restartedBlocked.body).error.code).toBe('TUNNEL_REVOKED')
    } finally { await upstream.close() }
  })

  it('loads legacy state without revokedOpenTunnels or openTunnelNames', async () => {
    const upstream = await startUpstream()
    try {
      const first = await start(upstream.port)
      await first.app.close()
      const file = join(first.dir, 'state.json')
      const legacy = JSON.parse(readFileSync(file, 'utf8'))
      delete legacy.revokedOpenTunnels
      delete legacy.openTunnelNames
      writeFileSync(file, JSON.stringify(legacy))
      const second = await start(upstream.port, first.dir)
      const status = await request(second.port, '/api/v1/account/opentunnel', {
        host: `${PUBLIC_HOST}:8080`, headers: { origin: `http://${PUBLIC_HOST}:8080`, cookie: second.cookie },
      })
      expect(status.status).toBe(200)
      expect(JSON.parse(status.body).tunnels[0]).toMatchObject({ id: 'tunnel123456', name: null })
      expect((await request(second.port, '/api/tunnel/tunnel123456', { ...second.headers })).status).toBe(200)
      const migrated = JSON.parse(readFileSync(file, 'utf8'))
      expect(migrated.revokedOpenTunnels).toEqual({})
      expect(migrated.openTunnelNames).toEqual({})
    } finally { await upstream.close() }
  })

  it('validates config conflicts and startup boundaries', () => {
    expect(() => createRemoteServer({
      account: ACCOUNT, password: PASS, dataFile: ':memory:', publicUrl: `http://${HOST}`,
      opentunnel: { host: HOST, upstreamUrl: 'http://127.0.0.1:8080' },
    })).toThrow()
    expect(() => normalizeOpenTunnelConfig(
      { host: 'ot.example.test', upstreamUrl: 'http://127.0.0.1:8080' },
      { publicUrl: 'http://dsh.example.test', opencodeHost: 'ot.example.test' },
    )).toThrow()
    expect(() => normalizeOpenTunnelConfig(
      { host: 'ot.example.test', upstreamUrl: 'http://8.8.8.8:8080' },
      { publicUrl: 'http://dsh.example.test' },
    )).toThrow()
    expect(() => normalizeOpenTunnelConfig(
      { host: 'ot.example.test', upstreamUrl: 'https://127.0.0.1:8080' },
      { publicUrl: 'http://dsh.example.test' },
    )).toThrow()
    expect(normalizeOpenTunnelConfig(
      { host: 'ot.example.test', upstreamUrl: 'http://opentunnel:8080' },
      { publicUrl: 'https://dsh.example.test' },
    ).publicUrl).toBe('https://ot.example.test')
    expect(parseOpenTunnelConfigFromEnv({ DSH_SERVER_OPENTUNNEL_HOST: 'ot.example.test', DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: 'http://127.0.0.1:8080' }, { publicUrl: 'http://dsh.example.test' })).toMatchObject({ host: 'ot.example.test' })
    expect(parseOpenTunnelConfigFromEnv({}, { publicUrl: 'http://dsh.example.test' })).toBeUndefined()
    expect(redactSensitive({ csr: CSR_SECRET, admin_token: ADMIN_TOKEN })).toEqual({ csr: '[REDACTED]', admin_token: '[REDACTED]' })
  })
})
