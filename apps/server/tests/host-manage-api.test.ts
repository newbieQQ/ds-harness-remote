import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createControlFrame } from '@ds-harness-remote/protocol'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { createRemoteServer } from '../src/server.js'
import { OPEN_TUNNEL_SUBPROTOCOL } from '../src/opentunnel.js'
import { pairingProof } from '../src/pairing.js'

const ACCOUNT = 'host-manage-owner@example.com'
const PASS = 'host-manage-test-password-123'
const ADMIN_TOKEN = 'host-manage-admin-token-secret'
const UPSTREAM_TOKEN = 'host-manage-upstream-token-secret'
const TOKEN_HASH = 'b'.repeat(64)
const CSR_SECRET = 'HOST-MANAGE-CSR-SECRET'
const CERT_SECRET = 'HOST-MANAGE-CERT-SECRET'
const CHAIN_SECRET = 'HOST-MANAGE-CHAIN-SECRET'
const HOST = 'ot.example.test'
const PUBLIC_HOST = 'dsh.example.test'
const PUBLIC_ORIGIN = `http://${PUBLIC_HOST}:8080`
const OPEN_TUNNEL_PATH = '/host/manage/opentunnel'

type Keys = { privateKey: string; publicKey: string }
type DeviceSeed = {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion: string
  harnessVersion?: string
  keys: Keys
}

interface UpstreamState {
  createStatus: number
  createDelayMs: number
  createCount: number
}

interface MockUpstream {
  port: number
  state: UpstreamState
  wsHeaders: Array<{ url: string; headers: IncomingHttpHeaders; protocol: string }>
  close: () => Promise<void>
}

function deviceSeed(role: 'host' | 'client', name: string): DeviceSeed {
  const keys = generateKeyPair()
  return {
    deviceId: randomUUID(),
    name,
    role,
    platform: role === 'host' ? 'win32' : 'android',
    identityKey: keys.publicKey,
    clientVersion: '0.7.0',
    ...(role === 'host' ? { harnessVersion: '1.0.0' } : {}),
    keys,
  }
}

function descriptor(device: DeviceSeed) {
  return {
    deviceId: device.deviceId,
    name: device.name,
    role: device.role,
    platform: device.platform,
    identityKey: device.identityKey,
    clientVersion: device.clientVersion,
    ...(device.harnessVersion !== undefined ? { harnessVersion: device.harnessVersion } : {}),
  }
}

async function startUpstream(): Promise<MockUpstream> {
  const state: UpstreamState = { createStatus: 201, createDelayMs: 0, createCount: 0 }
  const wsHeaders: MockUpstream['wsHeaders'] = []
  const upstreamSockets: WebSocket[] = []
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    autoPong: false,
    handleProtocols: protocols => (protocols.has(OPEN_TUNNEL_SUBPROTOCOL) ? OPEN_TUNNEL_SUBPROTOCOL : false),
  })
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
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
              hostname: 'tunnel123456.ot.example.com',
              state: 'offline',
              tokenHash: TOKEN_HASH,
              certificateCsr: CSR_SECRET,
              createdAt: '2026-12-19T00:00:00.000Z',
              certificate: {
                id: 'cert_1',
                state: { type: 'ready', certificate: CERT_SECRET, chain: CHAIN_SECRET, expiry: '2027-03-19T00:00:00.000Z' },
              },
            },
          }],
        }))
        return
      }
      if (req.method === 'POST' && url === '/api/tunnel') {
        state.createCount += 1
        const respond = () => {
          if (res.destroyed || res.writableEnded) return
          res.writeHead(state.createStatus, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ tunnel: { id: 'newtunnel123', hostname: 'newtunnel123.ot.example.com' }, token: UPSTREAM_TOKEN }))
        }
        if (state.createDelayMs > 0) setTimeout(respond, state.createDelayMs)
        else respond()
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
    const header = req.headers['sec-websocket-protocol']
    const offered = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map(value => value.trim())
    if (!offered.includes(OPEN_TUNNEL_SUBPROTOCOL)) {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      upstreamSockets.push(ws)
      wsHeaders.push({ url: req.url ?? '', headers: req.headers, protocol: ws.protocol })
      ws.on('message', (data, isBinary) => { if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: isBinary }) })
      ws.on('error', () => undefined)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    state,
    wsHeaders,
    close: async () => {
      for (const ws of upstreamSockets) {
        try { ws.terminate() } catch { /* ignore */ }
      }
      wss.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function rawRequest(targetPath: string, options: {
  host?: string
  method?: string
  headers?: Record<string, string>
  body?: string
} = {}, targetPort = port) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: targetPort,
      path: targetPath,
      method: options.method ?? 'GET',
      headers: {
        ...(options.host ? { host: options.host } : {}),
        ...(options.headers ?? {}),
      },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function cookieFrom(headers: IncomingHttpHeaders): string {
  const values = headers['set-cookie']
  const first = Array.isArray(values) ? values[0] : values
  return /dsh_session=[A-Za-z0-9_-]+/.exec(first ?? '')?.[0] ?? ''
}

async function api(targetPath: string, options: {
  method?: string
  token?: string
  cookie?: string
  body?: unknown
  headers?: Record<string, string>
  host?: string
} = {}) {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST')
  const headers: Record<string, string> = {
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.headers ?? {}),
  }
  let body: string | undefined
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  const response = await rawRequest(`/api/v1${targetPath}`, { host: options.host, method, headers, body })
  let data: any
  try { data = JSON.parse(response.body) } catch { data = undefined }
  return { ...response, data }
}

async function rawPairPost(exactPath: string, rawBody: string, proof?: string) {
  const response = await rawRequest(exactPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(proof ? { 'x-dsh-pairing-proof': proof } : {}),
    },
    body: rawBody,
  })
  let data: any
  try { data = JSON.parse(response.body) } catch { data = undefined }
  return { ...response, data }
}

let upstream: MockUpstream
let app: ReturnType<typeof createRemoteServer>
let dir: string
let port: number
let loginResult: { token: string; cookie: string }
const clientSockets: WebSocket[] = []

async function accountLogin() {
  const response = await api('/auth/login', {
    method: 'POST',
    body: { email: ACCOUNT, password: PASS },
  })
  expect(response.status).toBe(200)
  const cookie = cookieFrom(response.headers)
  expect(cookie).toMatch(/^dsh_session=/)
  return { token: response.data.token as string, cookie }
}

async function registerStandard(role: 'host' | 'client', token: string, name: string) {
  const seed = deviceSeed(role, name)
  const response = await api('/devices/register', {
    method: 'POST',
    token,
    body: { v: 1, device: descriptor(seed) },
  })
  expect(response.status).toBe(200)
  return { ...seed, accessToken: response.data.accessToken as string, refreshToken: response.data.refreshToken as string }
}

async function pairDevices() {
  const host = deviceSeed('host', 'paired-host')
  const mobile = deviceSeed('client', 'paired-mobile')
  const created = await rawPairPost('/api/v1/device-pairing/sessions', JSON.stringify({ v: 1, device: descriptor(host) }))
  expect(created.status).toBe(200)
  const session = {
    sessionId: created.data.sessionId as string,
    scanSecret: created.data.scanSecret as string,
    serverPublicKey: created.data.serverPublicKey as string,
  }
  const claimPath = `/api/v1/device-pairing/sessions/${session.sessionId}/claim`
  const claimRaw = JSON.stringify({ scanSecret: session.scanSecret, device: descriptor(mobile) })
  const claimed = await rawPairPost(claimPath, claimRaw, pairingProof(
    mobile.keys.privateKey, session.serverPublicKey, session.sessionId, claimPath, claimRaw, 'mobile',
  ))
  expect(claimed.status).toBe(200)
  const verificationCode = claimed.data.verificationCode as string

  const confirmPath = `/api/v1/device-pairing/sessions/${session.sessionId}/host/confirm`
  const confirmRaw = JSON.stringify({ submissionId: `submission-${randomUUID()}`, verificationCode })
  const confirmed = await rawPairPost(confirmPath, confirmRaw, pairingProof(
    host.keys.privateKey, session.serverPublicKey, session.sessionId, confirmPath, confirmRaw, 'host',
  ))
  expect(confirmed.status).toBe(200)
  expect(confirmed.data.state).toBe('completed')

  const mobileStatusPath = `/api/v1/device-pairing/sessions/${session.sessionId}/mobile/status`
  const mobileStatus = await rawPairPost(mobileStatusPath, '{}', pairingProof(
    mobile.keys.privateKey, session.serverPublicKey, session.sessionId, mobileStatusPath, '{}', 'mobile',
  ))
  expect(mobileStatus.status).toBe(200)
  expect(mobileStatus.data.state).toBe('completed')

  return {
    host,
    mobile,
    hostToken: confirmed.data.credentials.tokens.accessToken as string,
    mobileToken: mobileStatus.data.credentials.tokens.accessToken as string,
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('condition timed out')
}

async function waitForAsync(condition: () => Promise<boolean>, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('async condition timed out')
}

function postTunnel() {
  return rawRequest('/api/tunnel', {
    host: HOST,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

function openTunnelBridge(tunnelId: string): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/tunnel/${tunnelId}/connect`, [OPEN_TUNNEL_SUBPROTOCOL], {
    headers: { host: HOST },
  })
  clientSockets.push(ws)
  ws.on('error', () => undefined)
  return ws
}

async function connectHostControl(device: DeviceSeed, accessToken: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/connect`)
  clientSockets.push(ws)
  ws.on('error', () => undefined)
  await once(ws, 'open')
  const ack = new Promise<void>((resolve, reject) => {
    ws.once('message', data => {
      try {
        const frame = JSON.parse(Buffer.from(data as Buffer).toString('utf8')) as { type?: string }
        if (frame.type === 'hello.ack') resolve()
        else reject(new Error(`unexpected frame ${frame.type}`))
      } catch (error) { reject(error) }
    })
  })
  ws.send(JSON.stringify(createControlFrame('hello', {
    role: device.role,
    deviceId: device.deviceId,
    accessToken,
    protocols: [1],
    capabilities: ['transport.relay'],
    clientVersion: device.clientVersion,
  })))
  await ack
  return ws
}

beforeEach(async () => {
  upstream = await startUpstream()
  dir = mkdtempSync(join(tmpdir(), 'host-manage-'))
  app = createRemoteServer({
    account: ACCOUNT,
    password: PASS,
    dataFile: join(dir, 'state.json'),
    publicUrl: PUBLIC_ORIGIN,
    logLevel: 'debug',
    opentunnel: {
      host: HOST,
      upstreamUrl: `http://127.0.0.1:${upstream.port}`,
      adminToken: ADMIN_TOKEN,
    },
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  port = (app.server.address() as AddressInfo).port
  loginResult = await accountLogin()
})

afterEach(async () => {
  for (const ws of clientSockets.splice(0)) {
    try { ws.terminate() } catch { /* ignore */ }
  }
  await app.close().catch(() => undefined)
  await upstream.close().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})

describe('host management API authorization', () => {
  it('enforces the six-identity matrix and keeps auth/me/logout session-only', async () => {
    const standardHost = await registerStandard('host', loginResult.token, 'standard-host')
    const standardClient = await registerStandard('client', loginResult.token, 'standard-client')
    const paired = await pairDevices()
    const revokedHost = await registerStandard('host', loginResult.token, 'revoked-host')
    const revoke = await api(`/host/manage/devices/${revokedHost.deviceId}`, { method: 'DELETE', cookie: loginResult.cookie })
    expect(revoke.status).toBe(200)

    const paths = ['/host/manage/devices', '/host/manage/tunnels', OPEN_TUNNEL_PATH]
    for (const path of paths) {
      expect((await api(path, { cookie: loginResult.cookie })).status, `${path} cookie`).toBe(200)
      expect((await api(path, { token: standardHost.accessToken })).status, `${path} standard-host`).toBe(200)

      const denied: Array<[string, string]> = [
        ['standard-client', standardClient.accessToken],
        ['paired-host', paired.hostToken],
        ['paired-mobile', paired.mobileToken],
      ]
      for (const [label, token] of denied) {
        const response = await api(path, { token })
        expect(response.status, `${path} ${label}`).toBe(403)
        expect(response.data.error.code, `${path} ${label}`).toBe('WEB_ACCESS_DENIED')
      }

      const unauthorized: Array<[string, { token?: string }]> = [
        ['revoked-host', { token: revokedHost.accessToken }],
        ['missing', {}],
        ['invalid', { token: 'not-a-valid-access-token' }],
      ]
      for (const [label, options] of unauthorized) {
        const response = await api(path, options)
        expect(response.status, `${path} ${label}`).toBe(401)
        expect(response.data.error.code, `${path} ${label}`).toBe('UNAUTHORIZED')
      }
    }

    const deniedRegistration = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: standardClient.accessToken,
      body: { open: true },
    })
    expect(deniedRegistration.status).toBe(403)
    expect(deniedRegistration.data.error.code).toBe('WEB_ACCESS_DENIED')

    const deniedDelete = await api(`/host/manage/devices/${standardHost.deviceId}`, {
      method: 'DELETE',
      token: paired.hostToken,
    })
    expect(deniedDelete.status).toBe(403)
    expect(deniedDelete.data.error.code).toBe('WEB_ACCESS_DENIED')

    for (const [method, path, body] of [['GET', '/auth/me', undefined], ['POST', '/auth/logout', {}]] as const) {
      const response = await api(path, { method, token: standardHost.accessToken, body })
      expect(response.status, path).toBe(401)
      expect(response.data.error.code, path).toBe('ACCOUNT_AUTH_REQUIRED')
    }

    // Historical `/api/v1/account/*` device-bearer rejection is unchanged.
    const accountDevices = await api('/account/devices', { token: standardHost.accessToken })
    expect(accountDevices.status).toBe(401)
    expect(accountDevices.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')

    // A non-browser desktop Host sends no Origin/Sec-Fetch headers.
    const noOrigin = await api('/host/manage/devices', { token: standardHost.accessToken })
    expect(noOrigin.status).toBe(200)
  })
})

describe('host management operations', () => {
  it('lists, renames and revokes DSH devices with strict validation and immediate disconnect', async () => {
    const host = await registerStandard('host', loginResult.token, 'management-host')
    const target = await registerStandard('host', loginResult.token, 'target-host')

    const listed = await api('/host/manage/devices', { token: host.accessToken })
    expect(listed.status).toBe(200)
    expect(listed.data.serverUrl).toBe(PUBLIC_ORIGIN)
    expect(listed.data.transport).toBe('webrtc')
    expect(listed.data.items.map((item: { deviceId: string }) => item.deviceId)).toContain(target.deviceId)

    const targetWs = await connectHostControl(target, target.accessToken)
    const onlineList = await api('/host/manage/devices', { token: host.accessToken })
    expect(onlineList.data.items.find((item: { deviceId: string }) => item.deviceId === target.deviceId)).toMatchObject({
      online: true,
      name: 'target-host',
      role: 'host',
    })

    const renamed = await api(`/host/manage/devices/${target.deviceId}`, {
      method: 'PATCH',
      token: host.accessToken,
      body: { name: '  Renamed Host  ' },
    })
    expect(renamed.status).toBe(200)
    expect(renamed.data).toEqual({ name: 'Renamed Host' })

    const afterRename = await api('/host/manage/devices', { token: host.accessToken })
    expect(afterRename.data.items.find((item: { deviceId: string }) => item.deviceId === target.deviceId).name).toBe('Renamed Host')

    for (const body of [
      { name: '   ' },
      { name: 'x'.repeat(129) },
      { name: '\u4e2d'.repeat(43) },
      { name: 123 },
      { name: 'valid-name', extra: true },
    ]) {
      const invalid = await api(`/host/manage/devices/${target.deviceId}`, {
        method: 'PATCH',
        token: host.accessToken,
        body,
      })
      expect(invalid.status, JSON.stringify(body)).toBe(400)
      expect(invalid.data.error.code, JSON.stringify(body)).toBe('INVALID_MESSAGE')
    }

    const missing = await api('/host/manage/devices/does-not-exist', {
      method: 'PATCH',
      token: host.accessToken,
      body: { name: 'missing' },
    })
    expect(missing.status).toBe(404)
    expect(missing.data.error.code).toBe('DEVICE_NOT_FOUND')

    const closed = once(targetWs, 'close')
    const revoked = await api(`/host/manage/devices/${target.deviceId}`, {
      method: 'DELETE',
      token: host.accessToken,
    })
    expect(revoked.status).toBe(200)
    expect(revoked.data).toEqual({ status: 'revoked' })
    const [closeCode] = await closed
    expect(closeCode).toBe(4001)

    const staleManage = await api('/host/manage/devices', { token: target.accessToken })
    expect(staleManage.status).toBe(401)
    expect(staleManage.data.error.code).toBe('UNAUTHORIZED')
    const staleDevice = await api('/me', { token: target.accessToken })
    expect(staleDevice.status).toBe(401)

    const finalList = await api('/host/manage/devices', { token: host.accessToken })
    expect(finalList.data.items.map((item: { deviceId: string }) => item.deviceId)).not.toContain(target.deviceId)
  })

  it('manages OpenTunnel status, rename, disable/enable, permanent delete and kicks active bridges', async () => {
    const host = await registerStandard('host', loginResult.token, 'tunnel-manager')

    const legacyTunnels = await api('/host/manage/tunnels', { token: host.accessToken })
    expect(legacyTunnels.status).toBe(200)
    expect(legacyTunnels.data.items).toHaveLength(1)
    expect(legacyTunnels.data.items[0]).toMatchObject({ service: 'opencode', enabled: false, online: false })

    const initial = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(initial.status).toBe(200)
    for (const secret of [ADMIN_TOKEN, UPSTREAM_TOKEN, TOKEN_HASH, CSR_SECRET, CERT_SECRET, CHAIN_SECRET]) {
      expect(initial.body).not.toContain(secret)
    }
    expect(initial.data.stats).toMatchObject({ available: true, tunnels: 1, tunnelConnections: 2 })
    expect(initial.data.tunnels[0]).toMatchObject({
      id: 'tunnel123456',
      certExpiresAt: '2027-03-19T00:00:00.000Z',
      disabled: false,
      name: null,
      online: false,
    })
    expect(initial.data.registration).toMatchObject({ open: false, expiresAt: null, remaining: 0, remainingUses: 0 })

    const renamed = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/name`, {
      method: 'POST',
      token: host.accessToken,
      body: { name: '  Desk Mac  ' },
    })
    expect(renamed.status).toBe(200)
    expect(renamed.data).toEqual({ id: 'tunnel123456', name: 'Desk Mac' })
    const afterRename = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterRename.data.tunnels[0].name).toBe('Desk Mac')

    for (const body of [
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { name: 123 },
      { name: 'valid', extra: true },
    ]) {
      const invalid = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/name`, {
        method: 'POST',
        token: host.accessToken,
        body,
      })
      expect(invalid.status, JSON.stringify(body)).toBe(400)
      expect(invalid.data.error.code, JSON.stringify(body)).toBe('INVALID_MESSAGE')
    }
    const invalidId = await api(`${OPEN_TUNNEL_PATH}/tunnels/bad_id/name`, {
      method: 'POST',
      token: host.accessToken,
      body: { name: 'ok' },
    })
    expect(invalidId.status).toBe(400)

    const bridge = openTunnelBridge('tunnel123456')
    await once(bridge, 'open')
    await waitFor(() => upstream.wsHeaders.length === 1)
    expect(bridge.protocol).toBe(OPEN_TUNNEL_SUBPROTOCOL)
    const bridgeClosed = once(bridge, 'close')
    const disabled = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/disable`, {
      method: 'POST',
      token: host.accessToken,
      body: {},
    })
    expect(disabled.status).toBe(200)
    expect(disabled.data).toMatchObject({ id: 'tunnel123456', disabled: true, activeBridges: 0 })
    const [bridgeCloseCode] = await bridgeClosed
    expect(bridgeCloseCode).toBe(4003)
    const afterDisable = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterDisable.data.tunnels[0]).toMatchObject({ disabled: true, activeBridges: 0, online: false })
    const blocked = await rawRequest('/api/tunnel/tunnel123456/certificate', { host: HOST })
    expect(blocked.status).toBe(403)
    expect(JSON.parse(blocked.body).error.code).toBe('TUNNEL_DISABLED')

    const enabled = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/enable`, {
      method: 'POST',
      token: host.accessToken,
      body: {},
    })
    expect(enabled.status).toBe(200)
    expect(enabled.data).toMatchObject({ id: 'tunnel123456', disabled: false, disabledAt: null, activeBridges: 0 })
    expect((await rawRequest('/api/tunnel/tunnel123456', { host: HOST })).status).toBe(200)

    const secondBridge = openTunnelBridge('tunnel123456')
    await once(secondBridge, 'open')
    await waitFor(() => upstream.wsHeaders.length === 2)
    const secondClosed = once(secondBridge, 'close')
    const revoked = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456`, {
      method: 'DELETE',
      token: host.accessToken,
    })
    expect(revoked.status).toBe(200)
    expect(revoked.data).toEqual({ status: 'revoked', id: 'tunnel123456' })
    const [secondCloseCode] = await secondClosed
    expect(secondCloseCode).toBe(4003)

    const afterRevoke = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterRevoke.data.tunnels).toEqual([])
    const renameRevoked = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/name`, {
      method: 'POST',
      token: host.accessToken,
      body: { name: 'Late Name' },
    })
    expect(renameRevoked.status).toBe(403)
    expect(renameRevoked.data.error.code).toBe('DEVICE_REVOKED')
    const enableRevoked = await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/enable`, {
      method: 'POST',
      token: host.accessToken,
      body: {},
    })
    expect(enableRevoked.status).toBe(403)
    expect(enableRevoked.data.error.code).toBe('TUNNEL_REVOKED')
    const blockedHttp = await rawRequest('/api/tunnel/tunnel123456', { host: HOST })
    expect(blockedHttp.status).toBe(403)
    expect(JSON.parse(blockedHttp.body).error.code).toBe('TUNNEL_REVOKED')

    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    expect(saved.revokedOpenTunnels.tunnel123456).toBeTypeOf('number')
    expect(saved.openTunnelNames.tunnel123456).toBeUndefined()
  })
})

describe('OpenTunnel anti-leech registration window', () => {
  it('auto-closes after a single success and prevents concurrent overuse', async () => {
    const host = await registerStandard('host', loginResult.token, 'window-manager')
    const opened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true },
    })
    expect(opened.status).toBe(200)
    expect(opened.data.registration).toMatchObject({
      open: true,
      remaining: 1,
      remainingUses: 1,
      maxRegistrations: 1,
      durationMinutes: 2,
    })
    expect(opened.data.registration.expiresAt).toBeTypeOf('number')

    const statusOpened = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(statusOpened.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    upstream.state.createStatus = 201
    upstream.state.createDelayMs = 80
    const [first, second] = await Promise.all([postTunnel(), postTunnel()])
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 403])
    const rejected = first.status === 403 ? first : second
    expect(JSON.parse(rejected.body).error.code).toBe('REGISTRATION_CLOSED')
    expect(upstream.state.createCount).toBe(1)

    const closed = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(closed.data.registration).toMatchObject({
      open: false,
      expiresAt: null,
      remaining: 0,
      remainingUses: 0,
      maxRegistrations: 0,
      durationMinutes: 0,
      remainingMs: 0,
    })

    const third = await postTunnel()
    expect(third.status).toBe(403)
    expect(JSON.parse(third.body).error.code).toBe('REGISTRATION_CLOSED')
    expect(upstream.state.createCount).toBe(1)
  })

  it('releases reservations on upstream failure and closes immediately on manual close', async () => {
    const host = await registerStandard('host', loginResult.token, 'window-failure-manager')

    const opened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 1 },
    })
    expect(opened.status).toBe(200)
    expect(opened.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    upstream.state.createStatus = 500
    upstream.state.createDelayMs = 10
    const failed = await postTunnel()
    expect(failed.status).toBe(500)
    expect(upstream.state.createCount).toBe(1)
    const afterFailure = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterFailure.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })
    expect(afterFailure.data.registration.expiresAt).toBeTypeOf('number')

    upstream.state.createStatus = 201
    upstream.state.createDelayMs = 0
    const succeeded = await postTunnel()
    expect(succeeded.status).toBe(201)
    const afterSuccess = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterSuccess.data.registration).toMatchObject({ open: false, expiresAt: null, remaining: 0, remainingUses: 0 })

    const reopenedByCookie = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      cookie: loginResult.cookie,
      body: { open: true, durationMinutes: 2, maxRegistrations: 3 },
    })
    expect(reopenedByCookie.status).toBe(200)
    expect(reopenedByCookie.data.registration).toMatchObject({ open: true, remaining: 3, remainingUses: 3 })

    const manuallyClosed = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: false },
    })
    expect(manuallyClosed.status).toBe(200)
    expect(manuallyClosed.data.registration).toMatchObject({
      open: false,
      expiresAt: null,
      remaining: 0,
      remainingUses: 0,
    })
    const afterManualClose = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterManualClose.data.registration.open).toBe(false)
    const blocked = await postTunnel()
    expect(blocked.status).toBe(403)
    expect(JSON.parse(blocked.body).error.code).toBe('REGISTRATION_CLOSED')
  })

  it('rejects cross-site Origin and Sec-Fetch-Site while allowing non-browser Host bearers', async () => {
    const host = await registerStandard('host', loginResult.token, 'window-csrf-manager')

    const crossOrigin = await api('/host/manage/devices', {
      token: host.accessToken,
      headers: { origin: 'https://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.data.error.code).toBe('AUTH_INVALID')

    const crossSite = await api('/host/manage/devices', {
      token: host.accessToken,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)
    expect(crossSite.data.error.code).toBe('AUTH_INVALID')

    const sameOrigin = await api('/host/manage/devices', {
      token: host.accessToken,
      headers: { origin: PUBLIC_ORIGIN },
    })
    expect(sameOrigin.status).toBe(200)

    const crossSiteOpen = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      headers: { origin: 'https://attacker.example' },
      body: { open: true },
    })
    expect(crossSiteOpen.status).toBe(403)
    expect(crossSiteOpen.data.error.code).toBe('AUTH_INVALID')
    const status = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(status.data.registration.open).toBe(false)
  })
})

describe('host management boundary regressions', () => {
  it('auto-closes an expired registration window', async () => {
    const host = await registerStandard('host', loginResult.token, 'expired-window-host')
    const opened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 1, maxRegistrations: 1 },
    })
    expect(opened.status).toBe(200)
    expect(opened.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    const nowSpy = vi.spyOn(Date, 'now')
    try {
      nowSpy.mockReturnValue(Date.now() + 61_000)
      const status = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
      expect(status.status).toBe(200)
      expect(status.data.registration).toMatchObject({
        open: false,
        expiresAt: null,
        remaining: 0,
        remainingUses: 0,
        maxRegistrations: 0,
        durationMinutes: 0,
      })
      const blocked = await postTunnel()
      expect(blocked.status).toBe(403)
      expect(JSON.parse(blocked.body).error.code).toBe('REGISTRATION_CLOSED')
      expect(upstream.state.createCount).toBe(0)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('keeps an old in-flight failure from mutating a replacement window', async () => {
    const host = await registerStandard('host', loginResult.token, 'replacement-window-host')
    const opened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 2 },
    })
    expect(opened.status).toBe(200)
    expect(opened.data.registration).toMatchObject({ remaining: 2, remainingUses: 2 })

    upstream.state.createStatus = 500
    upstream.state.createDelayMs = 160
    const first = postTunnel()
    await waitFor(() => upstream.state.createCount === 1)

    const during = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(during.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 2 })

    const closed = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: false },
    })
    expect(closed.status).toBe(200)
    const reopened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 2 },
    })
    expect(reopened.status).toBe(200)
    expect(reopened.data.registration).toMatchObject({ open: true, remaining: 2, remainingUses: 2 })

    const failed = await first
    expect(failed.status).toBe(500)
    const afterFailure = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterFailure.data.registration).toMatchObject({ open: true, remaining: 2, remainingUses: 2 })

    upstream.state.createStatus = 201
    upstream.state.createDelayMs = 0
    const succeeded = await postTunnel()
    expect(succeeded.status).toBe(201)
    const afterSuccess = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterSuccess.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })
  })

  it('releases the reservation when the client aborts an in-flight registration', async () => {
    const host = await registerStandard('host', loginResult.token, 'abort-window-host')
    await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 1 },
    })

    upstream.state.createStatus = 201
    upstream.state.createDelayMs = 140
    const aborted = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/api/tunnel',
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', 'content-length': '2' },
    }, res => {
      res.resume()
      res.on('error', () => undefined)
    })
    aborted.on('error', () => undefined)
    aborted.end('{}')
    await waitFor(() => upstream.state.createCount === 1)

    const during = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(during.data.registration).toMatchObject({ open: true, remaining: 0, remainingUses: 1 })

    aborted.destroy()
    await waitForAsync(async () => {
      const status = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
      return status.data.registration.remaining === 1
    })
    const afterAbort = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterAbort.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    upstream.state.createDelayMs = 0
    const succeeded = await postTunnel()
    expect(succeeded.status).toBe(201)
    const afterSuccess = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterSuccess.data.registration).toMatchObject({ open: false, remaining: 0, remainingUses: 0 })
  })

  it('releases the reservation after an oversized registration body returns 413', async () => {
    const host = await registerStandard('host', loginResult.token, 'oversized-window-host')
    await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 1 },
    })

    const oversized = ' '.repeat(1024 * 1024 + 16)
    const rejected = await rawRequest('/api/tunnel', {
      host: HOST,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(oversized)) },
      body: oversized,
    })
    expect(rejected.status).toBe(413)
    expect(JSON.parse(rejected.body).error.code).toBe('FRAME_TOO_LARGE')
    expect(upstream.state.createCount).toBe(0)

    const after413 = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(after413.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    upstream.state.createStatus = 201
    upstream.state.createDelayMs = 0
    const succeeded = await postTunnel()
    expect(succeeded.status).toBe(201)
    expect(upstream.state.createCount).toBe(1)
    const afterSuccess = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(afterSuccess.data.registration).toMatchObject({ open: false, remaining: 0, remainingUses: 0 })
  })

  it('sets Cache-Control: no-store on host management responses and errors', async () => {
    const host = await registerStandard('host', loginResult.token, 'no-store-host')
    const responses = [
      await api('/host/manage/devices', { token: host.accessToken }),
      await api('/host/manage/tunnels', { token: host.accessToken }),
      await api(OPEN_TUNNEL_PATH, { token: host.accessToken }),
      await api(`${OPEN_TUNNEL_PATH}/registration`, {
        method: 'POST',
        token: host.accessToken,
        body: { open: false },
      }),
      await api('/host/manage/devices', { cookie: loginResult.cookie }),
      await api('/host/manage/devices', { token: 'invalid-token' }),
    ]
    for (const response of responses) {
      expect(response.headers['cache-control']).toBe('no-store')
    }
  })

  it('never logs host management credentials, cookies, admin token or tunnel secrets', async () => {
    expect(app.logger.level).toBe('debug')
    const host = await registerStandard('host', loginResult.token, 'log-capture-host')
    const lines: string[] = []
    const capture = (...args: unknown[]) => {
      lines.push(args.map(value => (typeof value === 'string' ? value : String(value))).join(' '))
    }
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(capture)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(capture)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture)
    try {
      expect((await api('/host/manage/devices', { token: host.accessToken })).status).toBe(200)
      expect((await api(`${OPEN_TUNNEL_PATH}/registration`, {
        method: 'POST',
        token: host.accessToken,
        body: { open: true },
      })).status).toBe(200)
      expect((await api(OPEN_TUNNEL_PATH, { token: host.accessToken })).status).toBe(200)
      expect((await postTunnel()).status).toBe(201)
      expect((await api(OPEN_TUNNEL_PATH, { token: host.accessToken })).status).toBe(200)
      expect((await api(`${OPEN_TUNNEL_PATH}/tunnels/tunnel123456/name`, {
        method: 'POST',
        token: host.accessToken,
        body: { name: 'Log Check' },
      })).status).toBe(200)

      const rendered = lines.join('\n')
      expect(rendered).toContain('open_tunnel_registration_opened')
      expect(rendered).toContain('open_tunnel_registration_used')
      expect(rendered).toContain('open_tunnel_registration_closed')
      const secrets = [
        host.accessToken,
        loginResult.token,
        loginResult.cookie.replace(/^dsh_session=/, ''),
        ADMIN_TOKEN,
        UPSTREAM_TOKEN,
        TOKEN_HASH,
        CSR_SECRET,
        CERT_SECRET,
        CHAIN_SECRET,
      ]
      for (const secret of secrets) {
        expect(secret.length).toBeGreaterThan(0)
        expect(rendered, secret).not.toContain(secret)
      }
      expect(rendered).not.toContain('Bearer ')
      expect(rendered).not.toContain('dsh_session=')
    } finally {
      infoSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('denies inboundOnly, pairingRestricted and device_only independently with WEB_ACCESS_DENIED', async () => {
    const inbound = await registerStandard('host', loginResult.token, 'inbound-only-host')
    const restricted = await registerStandard('host', loginResult.token, 'pairing-restricted-host')
    const deviceOnly = await registerStandard('host', loginResult.token, 'device-only-host')
    const devices = (app.store as unknown as {
      state: { devices: Record<string, { accountKind?: string; pairingRestricted?: boolean; inboundOnly?: boolean }> }
    }).state.devices
    devices[inbound.deviceId] = {
      ...devices[inbound.deviceId]!,
      accountKind: 'standard',
      pairingRestricted: false,
      inboundOnly: true,
    }
    devices[restricted.deviceId] = {
      ...devices[restricted.deviceId]!,
      accountKind: 'standard',
      pairingRestricted: true,
      inboundOnly: false,
    }
    devices[deviceOnly.deviceId] = {
      ...devices[deviceOnly.deviceId]!,
      accountKind: 'device_only',
      pairingRestricted: false,
      inboundOnly: false,
    }

    const cases: Array<[string, string]> = [
      ['inboundOnly', inbound.accessToken],
      ['pairingRestricted', restricted.accessToken],
      ['device_only', deviceOnly.accessToken],
    ]
    for (const [label, token] of cases) {
      const response = await api('/host/manage/devices', { token })
      expect(response.status, label).toBe(403)
      expect(response.data.error.code, label).toBe('WEB_ACCESS_DENIED')
    }
  })

  it('keeps the reservation while upstream delays response headers and commits only on 2xx', async () => {
    const host = await registerStandard('host', loginResult.token, 'delayed-response-host')
    const opened = await api(`${OPEN_TUNNEL_PATH}/registration`, {
      method: 'POST',
      token: host.accessToken,
      body: { open: true, durationMinutes: 2, maxRegistrations: 1 },
    })
    expect(opened.status).toBe(200)
    expect(opened.data.registration).toMatchObject({ open: true, remaining: 1, remainingUses: 1 })

    upstream.state.createStatus = 200
    upstream.state.createDelayMs = 250
    const first = postTunnel()
    await waitFor(() => upstream.state.createCount === 1)
    // Let the client body/proxyReq finish writing before the delayed response headers arrive.
    await new Promise(resolve => setTimeout(resolve, 40))

    const during = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(during.data.registration).toMatchObject({ open: true, remaining: 0, remainingUses: 1 })
    const second = await postTunnel()
    expect(second.status).toBe(403)
    expect(JSON.parse(second.body).error.code).toBe('REGISTRATION_CLOSED')
    expect(upstream.state.createCount).toBe(1)

    const completed = await first
    expect(completed.status).toBe(200)
    const closed = await api(OPEN_TUNNEL_PATH, { token: host.accessToken })
    expect(closed.data.registration).toMatchObject({
      open: false,
      expiresAt: null,
      remaining: 0,
      remainingUses: 0,
      maxRegistrations: 0,
    })
    expect(upstream.state.createCount).toBe(1)
  })
})
