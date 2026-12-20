import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { WebSocket } from 'ws'
import { createControlFrame } from '@ds-harness-remote/protocol'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { createRemoteServer, type Config } from '../src/server.js'
import { redactSensitive } from '../src/logger.js'
import {
  PAIRING_MAX_ACTIVE_SESSIONS,
  PairingVault,
  decodeCanonicalBase64Url32,
  isUsableX25519PublicKey,
  pairingProof,
  pairingProofKey,
  verifyPairingProof,
} from '../src/pairing.js'

const account = 'owner@example.com'
const password = 'local-test-password'
const fixtureUrl = new URL('../../../packages/protocol/fixtures/pairing/v1/proof.json', import.meta.url)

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
type PairSession = {
  sessionId: string
  expiresAt: number
  serverPublicKey: string
  scanSecret: string
  host: DeviceSeed
}

let app: ReturnType<typeof createRemoteServer>
let dir: string
let base: string
const sockets: WebSocket[] = []

function deviceSeed(role: 'host' | 'client', name = role === 'host' ? 'pair-host' : 'pair-phone'): DeviceSeed {
  const keys = generateKeyPair()
  return {
    deviceId: randomUUID(),
    name,
    role,
    platform: role === 'host' ? 'desktop' : 'android',
    identityKey: keys.publicKey,
    clientVersion: '0.6.4',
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
    harnessVersion: device.harnessVersion ?? null,
  }
}
async function http(path: string, options: {
  method?: string
  body?: string | Uint8Array | unknown
  token?: string
  headers?: Record<string, string>
} = {}) {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...options.headers,
  }
  const body = options.body === undefined
    ? undefined
    : typeof options.body === 'string' || options.body instanceof Uint8Array
      ? options.body
      : JSON.stringify(options.body)
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: body as BodyInit }) })
  const text = await response.text()
  let data: any
  try { data = JSON.parse(text) } catch { data = text }
  return { status: response.status, data, text, headers: response.headers }
}
async function rawHttpRequest(options: {
  method?: string
  path: string
  headers: string[]
  body?: string
}): Promise<{ status: number; body: string }> {
  const port = (app.server.address() as { port: number }).port
  const body = options.body ?? ''
  const crlf = String.fromCharCode(13, 10)
  const lines = [
    `${options.method ?? 'POST'} ${options.path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    ...options.headers,
    `Content-Length: ${Buffer.byteLength(body, 'utf8')}`,
    'Connection: close',
    '',
    '',
  ]
  const requestText = lines.join(crlf) + body
  return await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const socket = createConnection(port, '127.0.0.1')
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('raw request timed out')) }, 5000)
    const chunks: string[] = []
    socket.on('connect', () => socket.write(requestText))
    socket.on('data', chunk => chunks.push(chunk.toString('utf8')))
    socket.on('error', error => { clearTimeout(timer); reject(error) })
    socket.on('end', () => {
      clearTimeout(timer)
      const text = chunks.join('')
      const match = /^HTTP\/1\.[01] ([0-9]{3})/u.exec(text)
      if (!match) { reject(new Error('invalid raw response')); return }
      const separator = text.indexOf('\r\n\r\n')
      const head = separator === -1 ? text : text.slice(0, separator)
      const rawBody = separator === -1 ? '' : text.slice(separator + 4)
      let body = rawBody
      if (/\r\ntransfer-encoding:\s*chunked\b/iu.test(`\r\n${head}`)) {
        let decoded = ''
        let offset = 0
        while (offset < rawBody.length) {
          const lineEnd = rawBody.indexOf('\r\n', offset)
          if (lineEnd === -1) break
          const size = Number.parseInt(rawBody.slice(offset, lineEnd), 16)
          if (!Number.isFinite(size) || size === 0) break
          const start = lineEnd + 2
          decoded += rawBody.slice(start, start + size)
          offset = start + size + 2
        }
        body = decoded
      }
      resolve({ status: Number(match[1]), body })
    })
  })
}
async function start(configOverrides: Partial<Config> = {}) {
  app = createRemoteServer({
    account,
    password,
    dataFile: join(dir, 'state.json'),
    publicUrl: 'http://localhost:8080',
    logLevel: 'silent',
    ...configOverrides,
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
}
async function restart(configOverrides: Partial<Config> = {}) {
  await app.close()
  await start(configOverrides)
}
async function accountLogin() {
  const login = await http('/api/v1/auth/login', { method: 'POST', body: { email: account, password } })
  expect(login.status).toBe(200)
  return login.data.token as string
}
function registrationDescriptor(device: DeviceSeed) {
  return {
    deviceId: device.deviceId,
    name: device.name,
    role: device.role,
    platform: device.platform,
    identityKey: device.identityKey,
    clientVersion: device.clientVersion,
    ...(device.role === 'host' && device.harnessVersion !== undefined ? { harnessVersion: device.harnessVersion } : {}),
  }
}
async function registerStandard(role: 'host' | 'client', token: string, name = `standard-${role}`) {
  const seed = deviceSeed(role, name)
  const result = await http('/api/v1/devices/register', {
    method: 'POST',
    token,
    body: { v: 1, device: registrationDescriptor(seed) },
  })
  expect(result.status).toBe(200)
  return { ...seed, ...result.data }
}
async function createSession(host: DeviceSeed, deepseekUserId?: string) {
  const raw = JSON.stringify({
    v: 1,
    device: descriptor(host),
    ...(deepseekUserId === undefined ? {} : { deepseekUserId }),
  })
  const result = await http('/api/v1/device-pairing/sessions', { method: 'POST', body: raw })
  return { result, raw }
}
async function createSessionOk(host: DeviceSeed, deepseekUserId?: string): Promise<PairSession> {
  const { result } = await createSession(host, deepseekUserId)
  expect(result.status).toBe(200)
  expect(result.data).toMatchObject({
    v: 1,
    scanSecret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    serverPublicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    host: descriptor(host),
  })
  expect(result.data.expiresAt).toBeGreaterThan(Date.now())
  return { ...result.data, host: { ...host } }
}
function actionSide(action: string): 'host' | 'mobile' {
  return action === 'claim' || action.startsWith('mobile/') ? 'mobile' : 'host'
}
function exactPath(session: PairSession, action: string): string {
  return `/api/v1/device-pairing/sessions/${session.sessionId}/${action}`
}
function signedHeaders(session: PairSession, action: string, privateKey: string, rawBody: string) {
  const proof = pairingProof(
    privateKey,
    session.serverPublicKey,
    session.sessionId,
    exactPath(session, action),
    rawBody,
    actionSide(action),
  )
  return { 'X-DSH-Pairing-Proof': proof }
}
async function signedPost(session: PairSession, action: string, privateKey: string, rawBody: string) {
  const headers = signedHeaders(session, action, privateKey, rawBody)
  return await http(exactPath(session, action), { method: 'POST', body: rawBody, headers })
}
async function signedPostWithRoot(
  session: PairSession,
  action: string,
  privateKey: string,
  rawBody: string,
  rootTextForSign: string,
) {
  const proof = pairingProof(
    privateKey,
    session.serverPublicKey,
    session.sessionId,
    exactPath(session, action),
    rootTextForSign,
    actionSide(action),
  )
  return await http(exactPath(session, action), {
    method: 'POST',
    body: rawBody,
    headers: { 'X-DSH-Pairing-Proof': proof },
  })
}
function claimBody(session: PairSession, mobile: DeviceSeed, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ scanSecret: session.scanSecret, device: descriptor(mobile), ...extra })
}
async function claimOk(session: PairSession, mobile: DeviceSeed) {
  const body = claimBody(session, mobile)
  const result = await signedPost(session, 'claim', mobile.keys.privateKey, body)
  expect(result.status).toBe(200)
  expect(result.data).toMatchObject({ state: 'claimed', expiresAt: session.expiresAt })
  expect(result.data.verificationCode).toMatch(/^[0-9]{8}$/u)
  return { body, result }
}
async function pairNew(host: DeviceSeed, mobile: DeviceSeed, deepseek?: { host?: string; mobile?: string }) {
  const session = await createSessionOk(host, deepseek?.host)
  const { body: claimedBody, result: claimResult } = await claimOk(session, mobile)
  const verificationCode = claimResult.data.verificationCode as string
  const confirmBody = JSON.stringify({
    submissionId: `submission-${randomUUID()}`,
    verificationCode,
  })
  const confirmed = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmBody)
  expect(confirmed.status).toBe(200)
  expect(confirmed.data.state).toBe('completed')
  const mobileStatus = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
  expect(mobileStatus.status).toBe(200)
  expect(mobileStatus.data.state).toBe('completed')
  return {
    session,
    mobile,
    host,
    claimedBody,
    verificationCode,
    confirmBody,
    confirmStatus: confirmed.data,
    mobileStatus: mobileStatus.data,
    hostCredentials: confirmed.data.credentials,
    mobileCredentials: mobileStatus.data.credentials,
  }
}

class Wire {
  messages: any[] = []
  waiters: (() => void)[] = []
  constructor(readonly ws: WebSocket) {
    ws.on('message', raw => {
      this.messages.push(JSON.parse(raw.toString()))
      for (const notify of this.waiters.splice(0)) notify()
    })
  }
  send(type: Parameters<typeof createControlFrame>[0], payload: unknown) {
    this.ws.send(JSON.stringify(createControlFrame(type, payload)))
  }
  async next(type: string): Promise<any> {
    const until = Date.now() + 3000
    while (Date.now() < until) {
      const index = this.messages.findIndex(message => message.type === type)
      if (index >= 0) return this.messages.splice(index, 1)[0].payload
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 50)
        this.waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
    throw new Error(`Missing frame ${type}`)
  }
  has(type: string): boolean {
    return this.messages.some(message => message.type === type)
  }
}
const fullCapabilities = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay']
async function openSocket(device: { deviceId: string; role: 'host' | 'client'; accessToken: string; clientVersion?: string }) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
  sockets.push(ws)
  const wire = new Wire(ws)
  await once(ws, 'open')
  wire.send('hello', {
    role: device.role,
    deviceId: device.deviceId,
    accessToken: device.accessToken,
    protocols: [1],
    capabilities: fullCapabilities,
    clientVersion: device.clientVersion ?? '0.6.4',
  })
  await wire.next('hello.ack')
  return wire
}
async function establishLink(hostWire: Wire, hostId: string, clientWire: Wire, clientId: string) {
  clientWire.send('connect.request', { hostDeviceId: hostId, preferredTransports: ['lan', 'relay'] })
  const incoming = await hostWire.next('connect.incoming')
  hostWire.send('connect.accepted', { connectionId: incoming.connectionId })
  const accepted = await clientWire.next('connect.accepted')
  expect(accepted.connectionId).toBe(incoming.connectionId)
  return incoming.connectionId as string
}
async function handshakeLink(hostWire: Wire, hostId: string, clientWire: Wire, clientId: string, connectionId: string) {
  clientWire.send('secure.handshake', { connectionId, targetDeviceId: hostId, step: 1, data: 'AQID' })
  const first = await hostWire.next('secure.handshake')
  expect(first).toMatchObject({ connectionId, targetDeviceId: hostId, step: 1 })
  hostWire.send('secure.handshake', { connectionId, targetDeviceId: clientId, step: 2, data: 'BAUG' })
  const second = await clientWire.next('secure.handshake')
  expect(second).toMatchObject({ connectionId, targetDeviceId: clientId, step: 2 })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-pairing-'))
  await start()
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of sockets.splice(0)) ws.terminate()
  await app.close().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})

describe('device pairing capabilities and static guide', () => {
  it('advertises device pairing capabilities without caching', async () => {
    const result = await http('/api/v1/auth/oauth/providers')
    expect(result.status).toBe(200)
    expect(result.data).toEqual({
      items: [],
      capabilities: { devicePairing: 'dsh-pairing-v1', devicePairingQr: 'fragment-ticket-v1' },
    })
    expect(result.headers.get('cache-control')).toBe('no-store')
  })

  it('serves a script-free, resource-free /pair guide before the SPA fallback with strict headers', async () => {
    const result = await http('/pair')
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(result.headers.get('referrer-policy')).toBe('no-referrer')
    expect(result.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const csp = result.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('unsafe-inline')
    expect(csp).not.toContain('https:')
    expect(result.text).not.toMatch(/<script\b/iu)
    expect(result.text).not.toMatch(/<link\b/iu)
    expect(result.text).not.toMatch(/\bsrc\s*=/iu)
    expect(result.text).not.toMatch(/\bhref\s*=/iu)
    expect(result.text).toContain('DSH-Go')
  })
})

describe('device pairing proof vectors', () => {
  it('matches all fixed vectors and rejects invalid keys, sides and tampering', () => {
    const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as {
      sessionId: string
      devicePrivateKey: string
      devicePublicKey: string
      serverPrivateKey: string
      serverPublicKey: string
      vectors: Array<{ side: 'host' | 'mobile'; path: string; body: string; proofKey: string; message: string; proof: string }>
    }
    expect(fixture.vectors).toHaveLength(3)
    for (const vector of fixture.vectors) {
      const key = pairingProofKey(
        fixture.devicePrivateKey,
        fixture.serverPublicKey,
        fixture.sessionId,
        vector.side,
      ).toString('base64url')
      expect(key).toBe(vector.proofKey)
      const bodyHash = createHash('sha256').update(vector.body, 'utf8').digest('hex')
      expect(`POST\n${vector.path}\n${bodyHash}`).toBe(vector.message)
      expect(pairingProof(
        fixture.devicePrivateKey,
        fixture.serverPublicKey,
        fixture.sessionId,
        vector.path,
        vector.body,
        vector.side,
      )).toBe(vector.proof)
      expect(verifyPairingProof({
        serverPrivateKey: fixture.serverPrivateKey,
        devicePublicKey: fixture.devicePublicKey,
        sessionId: fixture.sessionId,
        side: vector.side,
        exactPath: vector.path,
        rootText: vector.body,
        proof: vector.proof,
      })).toBe(true)
      expect(verifyPairingProof({
        serverPrivateKey: fixture.serverPrivateKey,
        devicePublicKey: fixture.devicePublicKey,
        sessionId: fixture.sessionId,
        side: vector.side === 'host' ? 'mobile' : 'host',
        exactPath: vector.path,
        rootText: vector.body,
        proof: vector.proof,
      })).toBe(false)
      expect(verifyPairingProof({
        serverPrivateKey: fixture.serverPrivateKey,
        devicePublicKey: fixture.devicePublicKey,
        sessionId: fixture.sessionId,
        side: vector.side,
        exactPath: vector.path,
        rootText: `${vector.body} `,
        proof: vector.proof,
      })).toBe(false)
    }
    expect(decodeCanonicalBase64Url32(fixture.devicePublicKey)).toHaveLength(32)
    expect(decodeCanonicalBase64Url32('B'.repeat(43))).toBeUndefined()
    expect(isUsableX25519PublicKey('A'.repeat(43))).toBe(false)
    expect(isUsableX25519PublicKey(fixture.devicePublicKey)).toBe(true)
    expect(verifyPairingProof({
      serverPrivateKey: fixture.serverPrivateKey,
      devicePublicKey: 'A'.repeat(43),
      sessionId: fixture.sessionId,
      side: 'host',
      exactPath: fixture.vectors[0]!.path,
      rootText: fixture.vectors[0]!.body,
      proof: fixture.vectors[0]!.proof,
    })).toBe(false)
  })

  it('uses deterministic secrets, independent memory keys and AES-256-GCM AAD binding', () => {
    const secret = 'test-pairing-secret'
    const vault = new PairingVault(':memory:', secret)
    const encrypted = vault.encrypt('00123456', 'aad-one')
    expect(vault.decrypt(encrypted, 'aad-one')).toBe('00123456')
    expect(() => vault.decrypt(encrypted, 'aad-two')).toThrow()
    expect(encrypted).not.toContain('00123456')
    const memoryA = new PairingVault(':memory:')
    const memoryB = new PairingVault(':memory:')
    const encryptedMemory = memoryA.encrypt('secret', 'aad')
    expect(memoryA.decrypt(encryptedMemory, 'aad')).toBe('secret')
    expect(() => memoryB.decrypt(encryptedMemory, 'aad')).toThrow()
    expect(vault.hmac('deepseek-user-id', 'user-1')).toBe(new PairingVault(':memory:', secret).hmac('deepseek-user-id', 'user-1'))
    expect(vault.hmac('deepseek-user-id', 'user-1')).not.toBe(vault.hmac('claim-request', 'user-1'))
    expect(redactSensitive({
      verificationCode: '00123456',
      scanSecret: 'A'.repeat(43),
      pairingSecret: 'operator-secret',
      pairingKey: 'key-material',
      proof: 'B'.repeat(43),
      sessionId: 'keep-session-id',
    })).toEqual({
      verificationCode: '[REDACTED]',
      scanSecret: '[REDACTED]',
      pairingSecret: '[REDACTED]',
      pairingKey: '[REDACTED]',
      proof: '[REDACTED]',
      sessionId: 'keep-session-id',
    })
  })
})

describe('device pairing session lifecycle', () => {
  it('runs create, resolve, claim, status, confirm and recovers identical credentials across restart without plaintext at rest', async () => {
    const host = deviceSeed('host', 'My computer')
    const mobile = deviceSeed('client', 'My phone')
    const deepseekUserId = 'deepseek-user-CANARY-123'
    const { result: created, raw: createRaw } = await createSession(host, deepseekUserId)
    expect(created.status).toBe(200)
    expect(created.headers.get('cache-control')).toBe('no-store')
    expect(created.headers.get('set-cookie')).toBeNull()
    expect(created.data.expiresAt).toBeGreaterThan(Date.now() + 179_000)
    const session: PairSession = { ...created.data, host: { ...host } }
    expect(JSON.stringify(created.data)).not.toContain(deepseekUserId)

    const resolved = await http('/api/v1/device-pairing/resolve', {
      method: 'POST',
      body: JSON.stringify({ ticket: session.scanSecret }),
    })
    expect(resolved.status).toBe(200)
    expect(resolved.data).toEqual(created.data)
    const resolvedAgain = await http('/api/v1/device-pairing/resolve', {
      method: 'POST',
      body: JSON.stringify({ ticket: session.scanSecret }),
    })
    expect(resolvedAgain.data).toEqual(created.data)
    expect((await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: 'A'.repeat(42) }),
    })).status).toBe(422)
    expect((await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', extra: true }),
    })).status).toBe(422)
    const unknownTicket = Buffer.alloc(32, 7).toString('base64url')
    expect((await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: unknownTicket }),
    })).status).toBe(404)

    const hostStatusBefore = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostStatusBefore.status).toBe(200)
    expect(hostStatusBefore.data).toMatchObject({
      v: 1, sessionId: session.sessionId, state: 'created', mobile: null,
      failureReason: null, attemptConsumed: false, submissionId: null, credentials: null,
    })
    const mobileBefore = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileBefore.status).toBe(401)
    expect(mobileBefore.data.error.code).toBe('PAIRING_PROOF_INVALID')
    expect((await http(exactPath(session, 'host/status'), { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await signedPost(session, 'host/status', mobile.keys.privateKey, '{}')).status).toBe(401)

    const wrongScanBody = JSON.stringify({ scanSecret: 'A'.repeat(43), device: descriptor(mobile) })
    const wrongScan = await signedPost(session, 'claim', mobile.keys.privateKey, wrongScanBody)
    expect(wrongScan.status).toBe(401)
    expect(wrongScan.data.error.code).toBe('PAIRING_SCAN_INVALID')

    const { body: claimRaw, result: claimResult } = await claimOk(session, mobile)
    expect(claimResult.headers.get('set-cookie')).toBeNull()
    const verificationCode = claimResult.data.verificationCode as string
    const claimReplay = await signedPost(session, 'claim', mobile.keys.privateKey, claimRaw)
    expect(claimReplay.status).toBe(200)
    expect(claimReplay.data.verificationCode).toBe(verificationCode)

    const otherMobile = deviceSeed('client', 'Other phone')
    const otherClaim = await signedPost(session, 'claim', otherMobile.keys.privateKey, JSON.stringify({
      scanSecret: session.scanSecret, device: descriptor(otherMobile),
    }))
    expect(otherClaim.status).toBe(409)
    expect(otherClaim.data.error.code).toBe('PAIRING_DEVICE_CONFLICT')
    const changedClaim = await signedPost(session, 'claim', mobile.keys.privateKey, JSON.stringify({
      scanSecret: session.scanSecret, device: { ...descriptor(mobile), name: 'Renamed phone' },
    }))
    expect(changedClaim.status).toBe(409)
    expect(changedClaim.data.error.code).toBe('PAIRING_DEVICE_CONFLICT')
    expect((await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: session.scanSecret }),
    })).status).toBe(404)

    const hostStatusClaimed = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostStatusClaimed.status).toBe(200)
    expect(hostStatusClaimed.data.state).toBe('claimed')
    expect(hostStatusClaimed.data.mobile).toEqual(descriptor(mobile))
    expect(hostStatusClaimed.data.submissionId).toBeNull()
    expect(JSON.stringify(hostStatusClaimed.data)).not.toContain(verificationCode)
    expect(JSON.stringify(claimResult.data)).not.toContain(session.scanSecret)
    const mobileStatusClaimed = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileStatusClaimed.status).toBe(200)
    expect(mobileStatusClaimed.data.state).toBe('claimed')
    expect(mobileStatusClaimed.data.submissionId).toBeNull()
    expect(JSON.stringify(mobileStatusClaimed.data)).not.toContain(verificationCode)

    // Invalid formats return 422 and do not consume the single attempt.
    const submissionId = `submission-${randomUUID()}`
    for (const bad of [
      { submissionId, verificationCode: '1234567' },
      { submissionId, verificationCode: '1234567a' },
      { submissionId: 'too-short', verificationCode },
      { submissionId, verificationCode, extra: true },
    ]) {
      const response = await signedPost(session, 'host/confirm', host.keys.privateKey, JSON.stringify(bad))
      expect(response.status).toBe(422)
      expect(response.data.error.code).toBe('INVALID_MESSAGE')
    }
    const hostStillClaimed = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostStillClaimed.data.state).toBe('claimed')
    expect(hostStillClaimed.data.attemptConsumed).toBe(false)

    const confirmRaw = JSON.stringify({ submissionId, verificationCode })
    const confirmed = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
    expect(confirmed.status).toBe(200)
    expect(confirmed.data.state).toBe('completed')
    expect(confirmed.data.attemptConsumed).toBe(true)
    expect(confirmed.data.submissionId).toBe(submissionId)
    expect(confirmed.data.credentials).toMatchObject({
      account: expect.stringMatching(/^dsh-device:[0-9a-f-]{36}$/u),
      accountKind: 'device_only',
      device: descriptor(host),
      inboundOnly: true,
      pairingRestricted: true,
      tokens: {
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
      },
    })
    const hostCredentials = confirmed.data.credentials

    const mobileCompleted = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileCompleted.status).toBe(200)
    expect(mobileCompleted.data.state).toBe('completed')
    expect(mobileCompleted.data.submissionId).toBeNull()
    expect(mobileCompleted.data.credentials).toMatchObject({
      account: hostCredentials.account,
      accountKind: 'device_only',
      device: descriptor(mobile),
      inboundOnly: false,
      pairingRestricted: true,
    })
    expect(mobileCompleted.data.credentials.tokens.accessToken).not.toBe(hostCredentials.tokens.accessToken)
    expect(mobileCompleted.data.credentials.tokens.refreshToken).not.toBe(hostCredentials.tokens.refreshToken)

    // Replaying the exact original confirmation is idempotent; changed content is rejected.
    const confirmReplay = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
    expect(confirmReplay.status).toBe(200)
    expect(confirmReplay.data.credentials).toEqual(hostCredentials)
    const changedCode = `${verificationCode.slice(0, 7)}${verificationCode.endsWith('0') ? '1' : '0'}`
    const confirmChanged = await signedPost(session, 'host/confirm', host.keys.privateKey, JSON.stringify({
      submissionId, verificationCode: changedCode,
    }))
    expect(confirmChanged.status).toBe(409)
    expect(confirmChanged.data.error.code).toBe('PAIRING_ATTEMPT_USED')
    const confirmOtherSubmission = await signedPost(session, 'host/confirm', host.keys.privateKey, JSON.stringify({
      submissionId: `submission-${randomUUID()}`, verificationCode,
    }))
    expect(confirmOtherSubmission.status).toBe(409)
    expect(confirmOtherSubmission.data.error.code).toBe('PAIRING_ATTEMPT_USED')

    // No plaintext secrets, codes or tokens ever reach state.json or logs.
    const stateRaw = readFileSync(join(dir, 'state.json'), 'utf8')
    for (const secret of [verificationCode, session.scanSecret, deepseekUserId, hostCredentials.tokens.accessToken, hostCredentials.tokens.refreshToken, mobileCompleted.data.credentials.tokens.accessToken, mobileCompleted.data.credentials.tokens.refreshToken, password]) {
      expect(stateRaw).not.toContain(secret)
    }
    expect(stateRaw).not.toContain(createRaw)
    const state = JSON.parse(stateRaw)
    expect(state.pairingSessions[session.sessionId].hostDeepseekDigest).toMatch(/^[a-f0-9]{64}$/u)
    expect(state.devices[host.deviceId].deepseekUserIdDigest).toMatchObject({ verified: false })
    expect(state.devices[host.deviceId].deepseekUserIdDigest.digest).toBe(state.pairingSessions[session.sessionId].hostDeepseekDigest)
    expect(readdirSync(dir)).toContain('pairing.key')

    await restart()
    const hostAfterRestart = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostAfterRestart.status).toBe(200)
    expect(hostAfterRestart.data.state).toBe('completed')
    expect(hostAfterRestart.data.credentials).toEqual(hostCredentials)
    const mobileAfterRestart = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileAfterRestart.status).toBe(200)
    expect(mobileAfterRestart.data.credentials.tokens).toEqual(mobileCompleted.data.credentials.tokens)
  })

  it('enforces one attempt, returns failed/verification_failed and does not reopen the session', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    const { result: claimResult } = await claimOk(session, mobile)
    const correct = claimResult.data.verificationCode as string
    const wrongCode = `${correct.slice(0, 7)}${correct.endsWith('0') ? '1' : '0'}`
    const submissionId = `submission-${randomUUID()}`
    const wrongRaw = JSON.stringify({ submissionId, verificationCode: wrongCode })
    const failed = await signedPost(session, 'host/confirm', host.keys.privateKey, wrongRaw)
    expect(failed.status).toBe(200)
    expect(failed.data).toMatchObject({
      state: 'failed', failureReason: 'verification_failed', attemptConsumed: true,
      submissionId, credentials: null,
    })
    const replay = await signedPost(session, 'host/confirm', host.keys.privateKey, wrongRaw)
    expect(replay.status).toBe(200)
    expect(replay.data).toMatchObject({ state: 'failed', failureReason: 'verification_failed', attemptConsumed: true })
    const changed = await signedPost(session, 'host/confirm', host.keys.privateKey, JSON.stringify({
      submissionId: `submission-${randomUUID()}`, verificationCode: correct,
    }))
    expect(changed.status).toBe(409)
    expect(changed.data.error.code).toBe('PAIRING_ATTEMPT_USED')
    const claimAfter = await signedPost(session, 'claim', mobile.keys.privateKey, claimBody(session, mobile))
    expect(claimAfter.status).toBe(409)
    expect(claimAfter.data.error.code).toBe('PAIRING_CLOSED')
    const cancelAfter = await signedPost(session, 'host/cancel', host.keys.privateKey, '{}')
    expect(cancelAfter.status).toBe(200)
    expect(cancelAfter.data.state).toBe('failed')
    const mobileStatus = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileStatus.status).toBe(200)
    expect(mobileStatus.data).toMatchObject({ state: 'failed', failureReason: 'verification_failed', credentials: null })
  })

  it('allows only one concurrent confirmation to consume the single attempt', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    const { result: claimResult } = await claimOk(session, mobile)
    const verificationCode = claimResult.data.verificationCode as string
    const submissionA = `submission-a-${randomUUID()}`
    const submissionB = `submission-b-${randomUUID()}`
    const rawA = JSON.stringify({ submissionId: submissionA, verificationCode })
    const rawB = JSON.stringify({ submissionId: submissionB, verificationCode })
    const [resultA, resultB] = await Promise.all([
      signedPost(session, 'host/confirm', host.keys.privateKey, rawA),
      signedPost(session, 'host/confirm', host.keys.privateKey, rawB),
    ])
    const statuses = [resultA.status, resultB.status].sort()
    expect(statuses).toEqual([200, 409])
    const rejected = resultA.status === 409 ? resultA : resultB
    expect(rejected.data.error.code).toBe('PAIRING_ATTEMPT_USED')
    const winnerRaw = resultA.status === 200 ? rawA : rawB
    const winner = await signedPost(session, 'host/confirm', host.keys.privateKey, winnerRaw)
    expect(winner.status).toBe(200)
    expect(winner.data.state).toBe('completed')
  })

  it('persists approved before completion and lets the same submission finish atomically after a failed write', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    const { result: claimResult } = await claimOk(session, mobile)
    const confirmRaw = JSON.stringify({
      submissionId: `submission-${randomUUID()}`,
      verificationCode: claimResult.data.verificationCode,
    })
    const store = app.store as unknown as { save: (...args: unknown[]) => Promise<void> }
    const originalSave = store.save.bind(app.store)
    let calls = 0
    const spy = vi.spyOn(store, 'save').mockImplementation(async (...args: unknown[]) => {
      calls += 1
      if (calls === 2) throw new Error('simulated disk failure')
      return await originalSave(...args)
    })
    let failed: Awaited<ReturnType<typeof signedPost>>
    try {
      failed = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
    } finally {
      spy.mockRestore()
    }
    expect(failed.status).toBe(500)
    const approved = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(approved.status).toBe(200)
    expect(approved.data).toMatchObject({ state: 'approved', attemptConsumed: true, credentials: null })
    expect(approved.data.submissionId).toEqual(expect.any(String))
    const confirmed = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
    expect(confirmed.status).toBe(200)
    expect(confirmed.data.state).toBe('completed')
    expect(confirmed.data.credentials).toMatchObject({ accountKind: 'device_only' })
  })

  it('rejects pairing a revoked device identity', async () => {
    const accountToken = await accountLogin()
    const host = await registerStandard('host', accountToken, 'revoked-host')
    const revoke = await http(`/api/v1/account/devices/${host.deviceId}`, { method: 'DELETE', token: accountToken })
    expect(revoke.status).toBe(200)
    const { result } = await createSession(host)
    expect(result.status).toBe(409)
    expect(result.data.error.code).toBe('PAIRING_DEVICE_CONFLICT')
  })

  it('cancels in non-terminal states and never rewrites terminal states', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    await claimOk(session, mobile)
    const hostCancel = await signedPost(session, 'host/cancel', host.keys.privateKey, '{}')
    expect(hostCancel.status).toBe(200)
    expect(hostCancel.data.state).toBe('cancelled')
    const repeated = await signedPost(session, 'mobile/cancel', mobile.keys.privateKey, '{}')
    expect(repeated.status).toBe(200)
    expect(repeated.data.state).toBe('cancelled')
    const claimAfter = await signedPost(session, 'claim', mobile.keys.privateKey, claimBody(session, mobile))
    expect(claimAfter.status).toBe(409)
    expect(claimAfter.data.error.code).toBe('PAIRING_CLOSED')
    const confirmAfter = await signedPost(session, 'host/confirm', host.keys.privateKey, JSON.stringify({
      submissionId: `submission-${randomUUID()}`, verificationCode: '12345678',
    }))
    expect(confirmAfter.status).toBe(409)
    expect(confirmAfter.data.error.code).toBe('PAIRING_CLOSED')

    const unclaimed = await createSessionOk(deviceSeed('host'))
    const mobileCancelBeforeClaim = await signedPost(unclaimed, 'mobile/cancel', mobile.keys.privateKey, '{}')
    expect(mobileCancelBeforeClaim.status).toBe(401)
    expect(mobileCancelBeforeClaim.data.error.code).toBe('PAIRING_PROOF_INVALID')
    const hostCancelUnclaimed = await signedPost(unclaimed, 'host/cancel', unclaimed.host.keys.privateKey, '{}')
    expect(hostCancelUnclaimed.status).toBe(200)
    expect(hostCancelUnclaimed.data.state).toBe('cancelled')
    expect((await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: unclaimed.scanSecret }),
    })).status).toBe(404)
  })

  it('expires sessions after 180s and removes completed results after the 480s recovery window', async () => {
    const now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const expiringHost = deviceSeed('host')
    const expiring = await createSessionOk(expiringHost)
    expect(expiring.expiresAt).toBe(now + 180_000)
    await http('/api/v1/device-pairing/resolve', { method: 'POST', body: JSON.stringify({ ticket: expiring.scanSecret }) })
    vi.spyOn(Date, 'now').mockImplementation(() => now + 180_001)
    const expiredResolve = await http('/api/v1/device-pairing/resolve', {
      method: 'POST', body: JSON.stringify({ ticket: expiring.scanSecret }),
    })
    expect(expiredResolve.status).toBe(404)
    expect(expiredResolve.data.error.code).toBe('PAIRING_NOT_FOUND')
    const expiredStatus = await signedPost(expiring, 'host/status', expiringHost.keys.privateKey, '{}')
    expect(expiredStatus.status).toBe(200)
    expect(expiredStatus.data.state).toBe('expired')

    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const paired = await pairNew(host, mobile)
    const beforeWindow = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(beforeWindow.status).toBe(200)
    expect(beforeWindow.data.credentials).toEqual(paired.hostCredentials)
    vi.spyOn(Date, 'now').mockImplementation(() => paired.session.expiresAt + 299_999)
    expect((await signedPost(paired.session, 'mobile/status', mobile.keys.privateKey, '{}')).status).toBe(200)
    vi.spyOn(Date, 'now').mockImplementation(() => paired.session.expiresAt + 300_000)
    const gone = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(gone.status).toBe(404)
    expect(gone.data.error.code).toBe('PAIRING_NOT_FOUND')
  })

  it('does not leak unclaimed mobile state through status or cancel probes', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    for (const action of ['mobile/status', 'mobile/cancel']) {
      const noProof = await http(exactPath(session, action), { method: 'POST', body: '{}' })
      expect(noProof.status, action).toBe(401)
      expect(noProof.data.error.code).toBe('PAIRING_PROOF_INVALID')
      expect(noProof.text).not.toContain('PAIRING_NOT_CLAIMED')
      const wrongProof = await http(exactPath(session, action), {
        method: 'POST',
        body: '{}',
        headers: { 'X-DSH-Pairing-Proof': 'A'.repeat(43) },
      })
      expect(wrongProof.status, action).toBe(401)
      expect(wrongProof.data.error.code).toBe('PAIRING_PROOF_INVALID')
      const signedWithMobileKey = await signedPost(session, action, mobile.keys.privateKey, '{}')
      expect(signedWithMobileKey.status, action).toBe(401)
      expect(signedWithMobileKey.data.error.code).toBe('PAIRING_PROOF_INVALID')
      expect(signedWithMobileKey.text).not.toContain('PAIRING_NOT_CLAIMED')
    }
    const hostStatus = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostStatus.status).toBe(200)
    expect(hostStatus.data).toMatchObject({ state: 'created', mobile: null, submissionId: null, credentials: null })
    await claimOk(session, mobile)
    const mobileStatus = await signedPost(session, 'mobile/status', mobile.keys.privateKey, '{}')
    expect(mobileStatus.status).toBe(200)
    expect(mobileStatus.data.state).toBe('claimed')
  })

  it('binds proofs to raw root JSON bytes, path case and preserved internal whitespace/order/escapes', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)

    // Path comparison is case-sensitive.
    const wrongCasePath = exactPath(session, 'host/status').replace('/host/status', '/Host/status')
    const wrongCaseProof = pairingProof(
      host.keys.privateKey, session.serverPublicKey, session.sessionId, wrongCasePath, '{}', 'host',
    )
    const wrongCase = await http(exactPath(session, 'host/status'), {
      method: 'POST',
      body: '{}',
      headers: { 'X-DSH-Pairing-Proof': wrongCaseProof },
    })
    expect(wrongCase.status).toBe(401)
    expect(wrongCase.data.error.code).toBe('PAIRING_PROOF_INVALID')

    // BOM and outer whitespace are excluded from the signed root text; internal bytes stay intact.
    const rootText = `{ "scanSecret" : "${session.scanSecret}" , "device" : ${JSON.stringify(descriptor(mobile))} }`
    const rawWithBom = `\uFEFF \n\t${rootText} \r\n`
    const withBom = await signedPostWithRoot(session, 'claim', mobile.keys.privateKey, rawWithBom, rootText)
    expect(withBom.status).toBe(200)
    expect(withBom.data.state).toBe('claimed')
    const hostStatus = await signedPost(session, 'host/status', host.keys.privateKey, '{}')
    expect(hostStatus.data.mobile).toEqual(descriptor(mobile))

    // Property order, internal whitespace and JSON escape spelling all change the proof input.
    const second = await createSessionOk(host)
    const mobile2 = deviceSeed('client', 'Phone A')
    const canonical = JSON.stringify({ scanSecret: second.scanSecret, device: descriptor(mobile2) })
    const escapedDevice = JSON.stringify(descriptor(mobile2)).replace('Phone A', 'Phone \\u0041')
    const reordered = `{ "device": ${escapedDevice} , "scanSecret": "${second.scanSecret}" }`
    const mismatched = await signedPostWithRoot(second, 'claim', mobile2.keys.privateKey, reordered, canonical)
    expect(mismatched.status).toBe(401)
    expect(mismatched.data.error.code).toBe('PAIRING_PROOF_INVALID')
    const matched = await signedPostWithRoot(second, 'claim', mobile2.keys.privateKey, reordered, reordered)
    expect(matched.status).toBe(200)
    expect(matched.data.state).toBe('claimed')
    const secondStatus = await signedPost(second, 'host/status', host.keys.privateKey, '{}')
    expect(secondStatus.data.mobile.name).toBe('Phone A')
  })

  it('rejects duplicate proof headers and non-JSON content types across pairing POST endpoints', async () => {
    const host = deviceSeed('host')
    const session = await createSessionOk(host)
    const statusPath = exactPath(session, 'host/status')
    const proof = pairingProof(host.keys.privateKey, session.serverPublicKey, session.sessionId, statusPath, '{}', 'host')

    const duplicate = await rawHttpRequest({
      path: statusPath,
      headers: [
        'Content-Type: application/json',
        `X-DSH-Pairing-Proof: ${proof}`,
        `X-DSH-Pairing-Proof: ${proof}`,
      ],
      body: '{}',
    })
    expect(duplicate.status).toBe(401)
    expect(JSON.parse(duplicate.body).error.code).toBe('PAIRING_PROOF_INVALID')

    const commaJoined = await rawHttpRequest({
      path: statusPath,
      headers: [
        'Content-Type: application/json',
        `X-DSH-Pairing-Proof: ${proof}, ${proof}`,
      ],
      body: '{}',
    })
    expect(commaJoined.status).toBe(401)
    expect(JSON.parse(commaJoined.body).error.code).toBe('PAIRING_PROOF_INVALID')

    const createBody = JSON.stringify({ v: 1, device: descriptor(host) })
    const duplicateOnCreate = await rawHttpRequest({
      path: '/api/v1/device-pairing/sessions',
      headers: [
        'Content-Type: application/json',
        `X-DSH-Pairing-Proof: ${proof}`,
        `X-DSH-Pairing-Proof: ${proof}`,
      ],
      body: createBody,
    })
    expect(duplicateOnCreate.status).toBe(401)
    expect(JSON.parse(duplicateOnCreate.body).error.code).toBe('PAIRING_PROOF_INVALID')

    for (const contentType of ['text/plain', 'application/jsonx', 'application/json; charset=latin1']) {
      const wrongActionType = await rawHttpRequest({
        path: statusPath,
        headers: [
          `Content-Type: ${contentType}`,
          `X-DSH-Pairing-Proof: ${proof}`,
        ],
        body: '{}',
      })
      expect(wrongActionType.status, contentType).toBe(415)
      expect(JSON.parse(wrongActionType.body).error.code).toBe('INVALID_MESSAGE')
    }
    const wrongCreateType = await rawHttpRequest({
      path: '/api/v1/device-pairing/sessions',
      headers: ['Content-Type: text/plain'],
      body: createBody,
    })
    expect(wrongCreateType.status).toBe(415)
    expect(JSON.parse(wrongCreateType.body).error.code).toBe('INVALID_MESSAGE')

    const validCharsetCreate = await rawHttpRequest({
      path: '/api/v1/device-pairing/sessions',
      headers: ['Content-Type: application/json; charset=utf-8'],
      body: createBody,
    })
    expect(validCharsetCreate.status).toBe(200)
  })

  it('preserves leading-zero 8-digit verification codes through claim, replay and confirm', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const session = await createSessionOk(host)
    const spy = vi.spyOn(
      app.store as unknown as { generateVerificationCode: () => string },
      'generateVerificationCode',
    ).mockReturnValue('00123456')
    try {
      const raw = claimBody(session, mobile)
      const claim = await signedPost(session, 'claim', mobile.keys.privateKey, raw)
      expect(claim.status).toBe(200)
      expect(claim.data.verificationCode).toBe('00123456')
      expect(claim.data.verificationCode).toHaveLength(8)
      const replay = await signedPost(session, 'claim', mobile.keys.privateKey, raw)
      expect(replay.status).toBe(200)
      expect(replay.data.verificationCode).toBe('00123456')
      const confirmRaw = JSON.stringify({
        submissionId: `submission-${randomUUID()}`,
        verificationCode: '00123456',
      })
      const confirm = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
      expect(confirm.status).toBe(200)
      expect(confirm.data.state).toBe('completed')
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects oversized pairing request bodies', async () => {
    const host = deviceSeed('host')
    const big = JSON.stringify({ v: 1, device: descriptor(host), pad: 'x'.repeat(8200) })
    const oversized = await http('/api/v1/device-pairing/sessions', { method: 'POST', body: big })
    expect(oversized.status).toBe(413)
    expect(oversized.data.error.code).toBe('FRAME_TOO_LARGE')
  })

  it('rejects duplicate keys, extra fields and invalid device keys', async () => {
    const host = deviceSeed('host')
    const baseBody = JSON.stringify({ v: 1, device: descriptor(host) })
    const duplicate = await http('/api/v1/device-pairing/sessions', {
      method: 'POST',
      body: baseBody.replace('"v":1', '"v":1,"v":1'),
    })
    expect(duplicate.status).toBe(422)
    expect(duplicate.data.error.code).toBe('INVALID_MESSAGE')
    const extra = await http('/api/v1/device-pairing/sessions', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: descriptor(host), unexpected: true }),
    })
    expect(extra.status).toBe(422)
    const lowOrder = await http('/api/v1/device-pairing/sessions', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: { ...descriptor(host), identityKey: 'A'.repeat(43) } }),
    })
    expect(lowOrder.status).toBe(422)
    const nonCanonical = await http('/api/v1/device-pairing/sessions', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: { ...descriptor(host), identityKey: 'B'.repeat(43) } }),
    })
    expect(nonCanonical.status).toBe(422)
    const wrongRole = await http('/api/v1/device-pairing/sessions', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: { ...descriptor(host), role: 'client' } }),
    })
    expect(wrongRole.status).toBe(422)
  })
})

describe('device pairing limits and optional secret', () => {
  it('enforces per-IP create, resolve and request rate limits', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => 1_800_000_000_000)
    const host = deviceSeed('host')
    let firstSession: PairSession | undefined
    for (let index = 0; index < 5; index += 1) {
      const session = await createSessionOk(host)
      firstSession ??= session
    }
    const sixth = await createSession(host)
    expect(sixth.result.status).toBe(429)
    expect(sixth.result.data.error.code).toBe('RATE_LIMITED')
    const session = firstSession!
    const ticketBody = JSON.stringify({ ticket: session.scanSecret })
    for (let index = 0; index < 30; index += 1) {
      const resolved = await http('/api/v1/device-pairing/resolve', { method: 'POST', body: ticketBody })
      expect(resolved.status).toBe(200)
    }
    const resolveLimited = await http('/api/v1/device-pairing/resolve', { method: 'POST', body: ticketBody })
    expect(resolveLimited.status).toBe(429)
    expect(resolveLimited.data.error.code).toBe('RATE_LIMITED')
  })

  it('enforces the pairing request rate limit including polling', async () => {
    const host = deviceSeed('host')
    const session = await createSessionOk(host)
    const proof = pairingProof(
      host.keys.privateKey, session.serverPublicKey, session.sessionId,
      exactPath(session, 'host/status'), '{}', 'host',
    )
    for (let index = 0; index < 120; index += 1) {
      const response = await http(exactPath(session, 'host/status'), {
        method: 'POST', body: '{}', headers: { 'X-DSH-Pairing-Proof': proof },
      })
      expect(response.status).toBe(200)
    }
    const limited = await http(exactPath(session, 'host/status'), {
      method: 'POST', body: '{}', headers: { 'X-DSH-Pairing-Proof': proof },
    })
    expect(limited.status).toBe(429)
    expect(limited.data.error.code).toBe('RATE_LIMITED')
  })

  it('caps active sessions at 1000 across creates', async () => {
    const host = deviceSeed('host')
    const device = {
      deviceId: host.deviceId, name: host.name, role: 'host' as const, platform: host.platform,
      identityKey: host.identityKey, clientVersion: host.clientVersion ?? null, harnessVersion: host.harnessVersion ?? null,
    }
    const saveSpy = vi.spyOn(app.store as unknown as { save: () => Promise<void> }, 'save').mockResolvedValue()
    try {
      for (let index = 0; index < PAIRING_MAX_ACTIVE_SESSIONS; index += 1) {
        await app.store.createPairingSession(device)
      }
      await expect(app.store.createPairingSession(device)).rejects.toMatchObject({ code: 'PAIRING_BUSY', status: 429 })
    } finally {
      saveSpy.mockRestore()
    }
  })

  it('honours DSH_SERVER_PAIRING_SECRET without creating pairing.key and keeps decryption bound to it', async () => {
    const secret = 'operator-supplied-pairing-secret'
    await restart({ pairingSecret: secret })
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const paired = await pairNew(host, mobile)
    expect(readdirSync(dir)).not.toContain('pairing.key')
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain(secret)
    await restart({ pairingSecret: secret })
    const recovered = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(recovered.status).toBe(200)
    expect(recovered.data.credentials).toEqual(paired.hostCredentials)
    await restart({ pairingSecret: 'different-secret' })
    const mismatched = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(mismatched.status).toBe(401)
    expect(mismatched.data.error.code).toBe('PAIRING_PROOF_INVALID')
  })

  it('enforces pairing.key permissions, secret priority, rotation and corruption fail-closed behavior', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const paired = await pairNew(host, mobile)
    const keyPath = join(dir, 'pairing.key')
    expect(existsSync(keyPath)).toBe(true)
    const keyText = readFileSync(keyPath, 'utf8')
    expect(keyText).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    if (process.platform !== 'win32') {
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain(keyText)

    // DSH_SERVER_PAIRING_SECRET takes priority over an existing pairing.key.
    await restart({ pairingSecret: 'override-secret' })
    const overridden = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(overridden.status).toBe(401)
    expect(overridden.data.error.code).toBe('PAIRING_PROOF_INVALID')

    // Without the explicit secret, the original key file again decrypts the session.
    await restart()
    const recovered = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(recovered.status).toBe(200)
    expect(recovered.data.credentials).toEqual(paired.hostCredentials)

    // Replacing pairing.key with another valid key fails decryption closed.
    const rotatedKey = randomBytes(32).toString('base64url')
    expect(rotatedKey).not.toBe(keyText)
    writeFileSync(keyPath, rotatedKey)
    await restart()
    const rotated = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(rotated.status).toBe(401)
    expect(rotated.data.error.code).toBe('PAIRING_PROOF_INVALID')

    // A corrupted key file fails closed for both status recovery and new encryption.
    writeFileSync(keyPath, 'not-a-valid-pairing-key')
    await restart()
    const corrupted = await signedPost(paired.session, 'host/status', host.keys.privateKey, '{}')
    expect(corrupted.status).toBe(401)
    expect(corrupted.data.error.code).toBe('PAIRING_PROOF_INVALID')
    const { result: createResult } = await createSession(deviceSeed('host'))
    expect(createResult.status).toBe(500)
    expect(createResult.data.error.code).toBe('INTERNAL_ERROR')
  })

  it('never logs pairing secrets during the full flow at non-silent debug level', async () => {
    await restart({ logLevel: 'debug' })
    expect(app.logger.level).toBe('debug')
    const lines: string[] = []
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(capture)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(capture)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture)
    try {
      const host = deviceSeed('host', 'Log Host')
      const mobile = deviceSeed('client', 'Log Phone')
      const deepseekHost = 'deepseek-log-host-CANARY'
      const deepseekMobile = 'deepseek-log-mobile-CANARY'
      const paired = await pairNew(host, mobile, { host: deepseekHost, mobile: deepseekMobile })
      const claimProof = pairingProof(
        mobile.keys.privateKey, paired.session.serverPublicKey, paired.session.sessionId,
        exactPath(paired.session, 'claim'), paired.claimedBody, 'mobile',
      )
      const statusProof = pairingProof(
        host.keys.privateKey, paired.session.serverPublicKey, paired.session.sessionId,
        exactPath(paired.session, 'host/status'), '{}', 'host',
      )
      const confirmProof = pairingProof(
        host.keys.privateKey, paired.session.serverPublicKey, paired.session.sessionId,
        exactPath(paired.session, 'host/confirm'), paired.confirmBody, 'host',
      )
      app.logger.info('pairing_log_capture_probe', { sessionId: paired.session.sessionId })
      const rendered = lines.join('\n')
      expect(rendered).toContain('pairing_log_capture_probe')
      const secrets = [
        paired.verificationCode,
        paired.session.scanSecret,
        paired.claimedBody,
        paired.confirmBody,
        deepseekHost,
        deepseekMobile,
        host.keys.privateKey,
        mobile.keys.privateKey,
        claimProof,
        statusProof,
        confirmProof,
        paired.hostCredentials.tokens.accessToken,
        paired.hostCredentials.tokens.refreshToken,
        paired.mobileCredentials.tokens.accessToken,
        paired.mobileCredentials.tokens.refreshToken,
      ]
      for (const secret of secrets) {
        expect(rendered, secret).not.toContain(secret)
      }
    } finally {
      infoSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})

describe('device-only accounts, restricted permissions and provisioning', () => {
  it('rejects password login, web sessions, account APIs, admin and role provisioning for paired devices', async () => {
    const accountToken = await accountLogin()
    const standardHost = await registerStandard('host', accountToken, 'standard-host')
    const standardClient = await registerStandard('client', accountToken, 'standard-client')
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const paired = await pairNew(host, mobile, { host: 'pairing-user-1', mobile: 'pairing-user-2' })
    const hostAccess = paired.hostCredentials.tokens.accessToken
    const mobileAccess = paired.mobileCredentials.tokens.accessToken
    const mobileRefresh = paired.mobileCredentials.tokens.refreshToken
    expect(paired.hostCredentials.account).toMatch(/^dsh-device:/u)

    const login = await http('/api/v1/auth/login', {
      method: 'POST', body: { email: paired.hostCredentials.account, password },
    })
    expect(login.status).toBe(401)
    expect(login.data.error.code).toBe('AUTH_INVALID')
    for (const path of ['/api/v1/auth/me', '/api/v1/account/devices', '/api/v1/account/tunnels']) {
      const response = await http(path, { token: mobileAccess })
      expect(response.status, path).toBe(401)
      expect(response.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
    }
    expect((await http('/api/v1/account/devices', { method: 'GET', headers: { Cookie: `dsh_session=${mobileAccess}` } })).status).toBe(401)
    expect((await http('/api/v1/devices/register', {
      method: 'POST', token: mobileAccess, body: { v: 1, device: descriptor(deviceSeed('host')) },
    })).status).toBe(401)
    const patch = await http(`/api/v1/account/devices/${host.deviceId}`, {
      method: 'PATCH', token: mobileAccess, body: { name: 'hijacked' },
    })
    expect(patch.status).toBe(403)
    expect(patch.data.error.code).toBe('WEB_ACCESS_DENIED')
    expect((await http(`/api/v1/account/devices/${host.deviceId}`, { method: 'DELETE', token: mobileAccess })).status).toBe(401)
    const ownedByHost = await http('/api/v1/devices/register-owned-role', {
      method: 'POST', token: hostAccess, body: { v: 1, device: registrationDescriptor(deviceSeed('client')) },
    })
    expect(ownedByHost.status).toBe(403)
    expect(ownedByHost.data.error.code).toBe('PAIRING_REQUIRED')
    const ownedByMobile = await http('/api/v1/devices/register-owned-role', {
      method: 'POST', token: mobileAccess, body: { v: 1, device: descriptor(deviceSeed('host')) },
    })
    expect(ownedByMobile.status).toBe(403)
    expect(ownedByMobile.data.error.code).toBe('PAIRING_REQUIRED')
    const reRegister = await http('/api/v1/devices/register', {
      method: 'POST', token: accountToken, body: { v: 1, device: descriptor(host) },
    })
    expect(reRegister.status).toBe(403)
    expect(reRegister.data.error.code).toBe('PAIRING_REQUIRED')

    // Automatic single-account authorization excludes pairing-restricted devices.
    const mobileHosts = await http('/api/v1/devices', { token: mobileAccess })
    expect(mobileHosts.status).toBe(200)
    expect(mobileHosts.data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host.deviceId])
    const standardHosts = await http('/api/v1/devices', { token: standardClient.accessToken })
    expect(standardHosts.data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([standardHost.deviceId])
    expect((await http(`/api/v1/devices/${standardHost.deviceId}`, { token: mobileAccess })).status).toBe(403)
    expect((await http(`/api/v1/devices/${host.deviceId}`, { token: standardClient.accessToken })).status).toBe(403)
    expect((await http(`/api/v1/devices/${host.deviceId}/presence`, { token: mobileAccess })).status).toBe(200)
    expect((await http(`/api/v1/devices/${mobile.deviceId}`, { token: hostAccess })).status).toBe(200)
    expect((await http(`/api/v1/devices/${standardClient.deviceId}`, { token: hostAccess })).status).toBe(403)
    const memberships = await http('/api/v1/device-memberships', { token: mobileAccess })
    expect(memberships.status).toBe(200)
    expect(memberships.data.items).toHaveLength(1)
    expect(memberships.data.items[0].peer.deviceId).toBe(host.deviceId)
    const standardMemberships = await http('/api/v1/device-memberships', { token: standardClient.accessToken })
    expect(standardMemberships.data.items.map((item: { peer: { deviceId: string } }) => item.peer.deviceId)).toEqual([standardHost.deviceId])

    // Device refresh still works and never becomes web/account authority.
    const refreshed = await http('/api/v1/auth/refresh', {
      method: 'POST', body: { deviceId: mobile.deviceId, refreshToken: mobileRefresh },
    })
    expect(refreshed.status).toBe(200)
    expect((await http('/api/v1/me', { token: refreshed.data.accessToken })).status).toBe(200)
    expect((await http('/api/v1/auth/me', { token: refreshed.data.accessToken })).status).toBe(401)
    const loginProfile = await accountLogin()
    expect(loginProfile).toBeTypeOf('string')
    const profile = await http('/api/v1/auth/me', { token: loginProfile })
    expect(profile.data.isAdmin).toBe(false)

    // Paired mobile may revoke its own device via /devices/self.
    const self = await http('/api/v1/devices/self', { method: 'DELETE', token: refreshed.data.accessToken })
    expect(self.status).toBe(200)
    expect((await http('/api/v1/me', { token: refreshed.data.accessToken })).status).toBe(401)
    expect((await http(`/api/v1/devices/${mobile.deviceId}`, { token: hostAccess })).status).toBe(403)
  })

  it('keeps existing standard devices compatible when both ends already belong to the configured account', async () => {
    const accountToken = await accountLogin()
    const host = await registerStandard('host', accountToken)
    const client = await registerStandard('client', accountToken)
    const session = await createSessionOk(host)
    const claimBodyRaw = claimBody(session, client)
    const claim = await signedPost(session, 'claim', client.keys.privateKey, claimBodyRaw)
    expect(claim.status).toBe(200)
    const confirmRaw = JSON.stringify({
      submissionId: `submission-${randomUUID()}`,
      verificationCode: claim.data.verificationCode,
    })
    const confirm = await signedPost(session, 'host/confirm', host.keys.privateKey, confirmRaw)
    expect(confirm.status).toBe(200)
    expect(confirm.data.state).toBe('completed')
    expect(confirm.data.credentials).toMatchObject({
      account,
      accountKind: 'standard',
      inboundOnly: false,
      pairingRestricted: false,
    })
    const mobileStatus = await signedPost(session, 'mobile/status', client.keys.privateKey, '{}')
    expect(mobileStatus.data.credentials).toMatchObject({ account, accountKind: 'standard' })
    const listed = await http('/api/v1/devices', { token: mobileStatus.data.credentials.tokens.accessToken })
    expect(listed.status).toBe(200)
    expect(listed.data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host.deviceId])
  })

  it('fails the session terminally with PAIRING_ACCOUNT_CONFLICT when the two ends have different owners', async () => {
    const hostA = deviceSeed('host')
    const mobileA = deviceSeed('client')
    const pairedA = await pairNew(hostA, mobileA)
    const hostB = deviceSeed('host')
    const mobileB = deviceSeed('client')
    const pairedB = await pairNew(hostB, mobileB)
    expect(pairedA.hostCredentials.account).not.toBe(pairedB.hostCredentials.account)

    const session = await createSessionOk(hostA)
    const claim = await signedPost(session, 'claim', mobileB.keys.privateKey, claimBody(session, mobileB))
    expect(claim.status).toBe(200)
    const confirmRaw = JSON.stringify({
      submissionId: `submission-${randomUUID()}`,
      verificationCode: claim.data.verificationCode,
    })
    const confirm = await signedPost(session, 'host/confirm', hostA.keys.privateKey, confirmRaw)
    expect(confirm.status).toBe(200)
    expect(confirm.data).toMatchObject({
      state: 'failed',
      failureReason: 'PAIRING_ACCOUNT_CONFLICT',
      attemptConsumed: true,
      credentials: null,
    })
    const confirmReplay = await signedPost(session, 'host/confirm', hostA.keys.privateKey, confirmRaw)
    expect(confirmReplay.status).toBe(200)
    expect(confirmReplay.data.failureReason).toBe('PAIRING_ACCOUNT_CONFLICT')
    const hostAList = await http(`/api/v1/devices/${hostB.deviceId}`, { token: pairedA.hostCredentials.tokens.accessToken })
    expect(hostAList.status).toBe(403)
    const mobileAList = await http(`/api/v1/devices/${hostB.deviceId}`, { token: pairedA.mobileCredentials.tokens.accessToken })
    expect(mobileAList.status).toBe(403)
    const mobileBHosts = await http('/api/v1/devices', { token: pairedB.mobileCredentials.tokens.accessToken })
    expect(mobileBHosts.data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([hostB.deviceId])
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    expect(state.devices[hostA.deviceId].ownerId).not.toBe(state.devices[hostB.deviceId].ownerId)
  })
})

describe('device memberships and gateway pair isolation', () => {
  it('lists only active relations with keyset pagination and revokes a single relation', async () => {
    const accountToken = await accountLogin()
    const host1 = await registerStandard('host', accountToken, 'host-1')
    const host2 = await registerStandard('host', accountToken, 'host-2')
    const client = await registerStandard('client', accountToken, 'client-1')
    const firstPage = await http('/api/v1/device-memberships?limit=1', { token: client.accessToken })
    expect(firstPage.status).toBe(200)
    expect(firstPage.data.items).toHaveLength(1)
    expect(firstPage.data.nextCursor).toEqual(expect.any(String))
    const secondPage = await http(`/api/v1/device-memberships?limit=1&cursor=${encodeURIComponent(firstPage.data.nextCursor)}`, { token: client.accessToken })
    expect(secondPage.status).toBe(200)
    expect(secondPage.data.items).toHaveLength(1)
    expect(secondPage.data.nextCursor).toBeNull()
    const ids = [firstPage.data.items[0].membershipId, secondPage.data.items[0].membershipId]
    expect(new Set(ids).size).toBe(2)
    const peers = [firstPage.data.items[0].peer.deviceId, secondPage.data.items[0].peer.deviceId].sort()
    expect(peers).toEqual([host1.deviceId, host2.deviceId].sort())
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'limit=1&limit=2', 'cursor=']) {
      const invalid = await http(`/api/v1/device-memberships?${query}`, { token: client.accessToken })
      expect(invalid.status, query).toBe(422)
    }
    expect((await http(`/api/v1/device-memberships/${host1.deviceId}`, { method: 'DELETE' })).status).toBe(401)
    const revoked = await http(`/api/v1/device-memberships/${host1.deviceId}`, { method: 'DELETE', token: client.accessToken })
    expect(revoked.status).toBe(200)
    expect(revoked.data).toEqual({ status: 'revoked' })
    const after = await http('/api/v1/device-memberships', { token: client.accessToken })
    expect(after.data.items.map((item: { peer: { deviceId: string } }) => item.peer.deviceId)).toEqual([host2.deviceId])
    expect((await http('/api/v1/devices', { token: client.accessToken })).data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host2.deviceId])
    expect((await http('/api/v1/me', { token: host1.accessToken })).status).toBe(200)
    expect((await http(`/api/v1/devices/${client.deviceId}`, { token: host1.accessToken })).status).toBe(403)
    expect((await http(`/api/v1/device-memberships/${host1.deviceId}`, { method: 'DELETE', token: client.accessToken })).status).toBe(403)
    expect((await http('/api/v1/device-memberships/unknown-peer', { method: 'DELETE', token: client.accessToken })).status).toBe(403)
    // Revoked relation persists across restart.
    await restart()
    expect((await http('/api/v1/devices', { token: client.accessToken })).data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host2.deviceId])
  })

  it('disconnects only the revoked device pair, keeps other links and sockets alive, tombstones late frames and restores only upon re-pairing', async () => {
    const host = deviceSeed('host', 'multi-host')
    const mobile = deviceSeed('client', 'phone-1')
    const mobile2 = deviceSeed('client', 'phone-2')
    const paired1 = await pairNew(host, mobile)
    const paired2 = await pairNew(host, mobile2)
    const hostDevice = { deviceId: host.deviceId, role: 'host' as const, accessToken: paired2.hostCredentials.tokens.accessToken }
    const mobileDevice = { deviceId: mobile.deviceId, role: 'client' as const, accessToken: paired1.mobileCredentials.tokens.accessToken }
    const mobile2Device = { deviceId: mobile2.deviceId, role: 'client' as const, accessToken: paired2.mobileCredentials.tokens.accessToken }
    const hostWire = await openSocket(hostDevice)
    const mobileWire = await openSocket(mobileDevice)
    const mobile2Wire = await openSocket(mobile2Device)
    const connection1 = await establishLink(hostWire, host.deviceId, mobileWire, mobile.deviceId)
    const connection2 = await establishLink(hostWire, host.deviceId, mobile2Wire, mobile2.deviceId)
    await handshakeLink(hostWire, host.deviceId, mobileWire, mobile.deviceId, connection1)
    await handshakeLink(hostWire, host.deviceId, mobile2Wire, mobile2.deviceId, connection2)

    const turnBefore = await http(`/api/v1/turn/credentials?connection_id=${connection1}`, { token: mobileDevice.accessToken })
    expect(turnBefore.status).toBe(200)
    const hostMemberships = await http('/api/v1/device-memberships', { token: hostDevice.accessToken })
    expect(hostMemberships.data.items.map((item: { peer: { deviceId: string } }) => item.peer.deviceId).sort()).toEqual([mobile.deviceId, mobile2.deviceId].sort())
    const mobileMemberships = await http('/api/v1/device-memberships', { token: mobileDevice.accessToken })
    expect(mobileMemberships.data.items).toHaveLength(1)
    expect(mobileMemberships.data.items[0].peer.deviceId).toBe(host.deviceId)

    const revoked = await http(`/api/v1/device-memberships/${host.deviceId}`, { method: 'DELETE', token: mobileDevice.accessToken })
    expect(revoked.status).toBe(200)
    await vi.waitFor(() => expect(mobileWire.has('error')).toBe(true))
    const errorFrame = await mobileWire.next('error')
    expect(errorFrame).toMatchObject({ connectionId: connection1 })

    // Both Control sockets stay alive; the other pair's ready link keeps relaying.
    mobileWire.send('ping', { nonce: 'mobile-alive' })
    expect((await mobileWire.next('pong')).nonce).toBe('mobile-alive')
    hostWire.send('ping', { nonce: 'host-alive' })
    expect((await hostWire.next('pong')).nonce).toBe('host-alive')
    mobile2Wire.send('relay', { connectionId: connection2, targetDeviceId: host.deviceId, counter: 0, ciphertext: 'AQID' })
    const relayed = await hostWire.next('relay')
    expect(relayed).toMatchObject({ connectionId: connection2, ciphertext: 'AQID', counter: 0 })

    // Late frames for the dropped connection are silently counted, and TURN no longer authorizes it.
    mobileWire.send('relay', { connectionId: connection1, targetDeviceId: host.deviceId, counter: 0, ciphertext: 'AQID' })
    await vi.waitFor(() => expect(app.gateway.droppedLinkFrameCount(connection1)).toBeGreaterThanOrEqual(1))
    expect((await http(`/api/v1/turn/credentials?connection_id=${connection1}`, { token: mobileDevice.accessToken })).status).toBe(404)
    expect((await http('/api/v1/devices', { token: mobileDevice.accessToken })).data.items).toEqual([])
    expect((await http(`/api/v1/devices/${mobile.deviceId}`, { token: hostDevice.accessToken })).status).toBe(403)
    expect((await http('/api/v1/devices', { token: mobile2Device.accessToken })).data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host.deviceId])
    const oldStatus = await signedPost(paired1.session, 'host/status', host.keys.privateKey, '{}')
    expect(oldStatus.status).toBe(404)

    // A new connect.request for the revoked pair is denied and emits no incoming frame.
    mobileWire.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['relay'] })
    const denied = await mobileWire.next('error')
    expect(denied).toMatchObject({ code: 'MEMBERSHIP_REQUIRED', retryable: false })
    hostWire.send('ping', { nonce: 'no-incoming' })
    expect((await hostWire.next('pong')).nonce).toBe('no-incoming')
    expect(hostWire.has('connect.incoming')).toBe(false)

    // Re-pairing the same host and phone restores only that pair with a fresh session.
    const restored = await pairNew(host, mobile)
    expect(restored.hostCredentials.account).toBe(paired1.hostCredentials.account)
    expect((await http('/api/v1/devices', { token: restored.mobileCredentials.tokens.accessToken })).data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host.deviceId])

    // Revoking a device itself still tears down all of its sockets and links.
    const mobile2Closed = once(mobile2Wire.ws, 'close')
    expect((await http('/api/v1/devices/self', { method: 'DELETE', token: mobile2Device.accessToken })).status).toBe(200)
    const [closeCode] = await mobile2Closed
    expect(closeCode).toBe(4001)
    hostWire.send('ping', { nonce: 'host-survives-revoke' })
    expect((await hostWire.next('pong')).nonce).toBe('host-survives-revoke')
  })

  it('rejects TURN authorization for pending, relay-only ready and revoked-relation links', async () => {
    const host = deviceSeed('host')
    const mobile = deviceSeed('client')
    const paired = await pairNew(host, mobile)
    const hostDevice = { deviceId: host.deviceId, role: 'host' as const, accessToken: paired.hostCredentials.tokens.accessToken }
    const mobileDevice = { deviceId: mobile.deviceId, role: 'client' as const, accessToken: paired.mobileCredentials.tokens.accessToken }
    const hostWire = await openSocket(hostDevice)
    const mobileWire = await openSocket(mobileDevice)
    expect(app.gateway.authorizeIce(host.deviceId, 'unknown-connection')).toBe(false)

    // pending link: not authorized.
    mobileWire.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['lan', 'relay'] })
    const link1 = await hostWire.next('connect.incoming')
    expect(app.gateway.authorizeIce(host.deviceId, link1.connectionId)).toBe(false)
    expect(app.gateway.authorizeIce(mobile.deviceId, link1.connectionId)).toBe(false)

    // accepted (not yet ready) and ready non-relay: both authorized.
    hostWire.send('connect.accepted', { connectionId: link1.connectionId })
    await mobileWire.next('connect.accepted')
    expect(app.gateway.authorizeIce(host.deviceId, link1.connectionId)).toBe(true)
    expect(app.gateway.authorizeIce(mobile.deviceId, link1.connectionId)).toBe(true)
    await handshakeLink(hostWire, host.deviceId, mobileWire, mobile.deviceId, link1.connectionId)
    expect(app.gateway.authorizeIce(host.deviceId, link1.connectionId)).toBe(true)
    expect(app.gateway.authorizeIce(mobile.deviceId, link1.connectionId)).toBe(true)

    // relay-only link: authorized while accepted, rejected once ready.
    mobileWire.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['relay'] })
    const link2 = await hostWire.next('connect.incoming')
    hostWire.send('connect.accepted', { connectionId: link2.connectionId })
    await mobileWire.next('connect.accepted')
    expect(app.gateway.authorizeIce(host.deviceId, link2.connectionId)).toBe(true)
    await handshakeLink(hostWire, host.deviceId, mobileWire, mobile.deviceId, link2.connectionId)
    expect(app.gateway.authorizeIce(host.deviceId, link2.connectionId)).toBe(false)
    expect(app.gateway.authorizeIce(mobile.deviceId, link2.connectionId)).toBe(false)

    // Direct relation revocation without gateway notification still fails authorizeIce closed.
    mobileWire.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['lan', 'relay'] })
    const link3 = await hostWire.next('connect.incoming')
    hostWire.send('connect.accepted', { connectionId: link3.connectionId })
    await mobileWire.next('connect.accepted')
    await handshakeLink(hostWire, host.deviceId, mobileWire, mobile.deviceId, link3.connectionId)
    expect(app.gateway.authorizeIce(host.deviceId, link3.connectionId)).toBe(true)
    expect(app.gateway.authorizeIce(mobile.deviceId, link3.connectionId)).toBe(true)
    await app.store.revokeDeviceMembership(host.deviceId, mobile.deviceId)
    expect(app.gateway.authorizeIce(host.deviceId, link3.connectionId)).toBe(false)
    expect(app.gateway.authorizeIce(mobile.deviceId, link3.connectionId)).toBe(false)
  })
})

describe('legacy state compatibility', () => {
  it('loads legacy state.json without pairing fields and fills defaults without data loss', async () => {
    const accountToken = await accountLogin()
    const host = await registerStandard('host', accountToken, 'legacy-host')
    const client = await registerStandard('client', accountToken, 'legacy-client')
    await app.close()
    expect(readdirSync(dir)).toEqual(['state.json'])
    const file = join(dir, 'state.json')
    const legacy = JSON.parse(readFileSync(file, 'utf8'))
    delete legacy.webSessions
    delete legacy.pairingSessions
    delete legacy.memberships
    delete legacy.pairingAudit
    for (const device of Object.values(legacy.devices) as Array<Record<string, unknown>>) {
      delete device.ownerId
      delete device.accountKind
      delete device.pairingRestricted
      delete device.inboundOnly
      delete device.deepseekUserIdDigest
    }
    writeFileSync(file, JSON.stringify(legacy))
    await start()
    expect(readdirSync(dir)).toEqual(['state.json'])
    const listed = await http('/api/v1/devices', { token: client.accessToken })
    expect(listed.status).toBe(200)
    expect(listed.data.items.map((item: { deviceId: string }) => item.deviceId)).toEqual([host.deviceId])
    const memberships = await http('/api/v1/device-memberships', { token: client.accessToken })
    expect(memberships.status).toBe(200)
    expect(memberships.data.items).toHaveLength(1)
    const me = await http('/api/v1/me', { token: host.accessToken })
    expect(me.status).toBe(200)
    const refreshed = await http('/api/v1/auth/refresh', {
      method: 'POST', body: { deviceId: client.deviceId, refreshToken: client.refreshToken },
    })
    expect(refreshed.status).toBe(200)
    const migrated = JSON.parse(readFileSync(file, 'utf8'))
    expect(migrated.pairingSessions).toEqual({})
    expect(migrated.memberships).toEqual({})
    expect(migrated.pairingAudit).toEqual([])
    expect(migrated.devices[host.deviceId]).toMatchObject({
      ownerId: account,
      accountKind: 'standard',
      pairingRestricted: false,
      inboundOnly: false,
    })
  })
})
