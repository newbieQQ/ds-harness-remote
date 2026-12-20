import { request as httpRequest, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type ClientOptions } from 'ws'
import type { Logger } from './logger.js'
import { ApiError, OPEN_TUNNEL_ID_PATTERN, type Store } from './store.js'
import {
  forwardHttpRequestHeaders,
  forwardResponseHeaders,
  forwardWebSocketRequestHeaders,
  hostWithoutPort,
  normalizeWireCloseCode,
  rawDataToBuffer,
  truncateCloseReason,
} from './tunnel.js'

export const OPEN_TUNNEL_SUBPROTOCOL = 'opentunnel'
export const OPEN_TUNNEL_REGISTRATION_BODY_LIMIT = 1024 * 1024
export const OPEN_TUNNEL_ADMIN_TIMEOUT_MS = 4000
const OPEN_TUNNEL_WS_MAX_PAYLOAD = 16 * 1024 * 1024
const OPEN_TUNNEL_ADMIN_LIMIT = 4 * 1024 * 1024
const OPEN_TUNNEL_UPGRADE_HANDSHAKE_TIMEOUT_MS = 10_000
const OPEN_TUNNEL_KICK_GRACE_MS = 250
const OPEN_TUNNEL_MAX_SUBPROTOCOLS = 16
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const HOST_PATTERN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`)
const SINGLE_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/

export interface OpenTunnelConfig {
  host: string
  upstreamUrl: string
  adminToken?: string
  publicUrl?: string
}

export interface NormalizedOpenTunnelConfig {
  host: string
  upstreamUrl: URL
  adminToken?: string
  publicUrl: string
}

export interface OpenTunnelRegistrationStatus {
  open: boolean
  expiresAt: number | null
  remainingMs: number
  /** Remaining registrations immediately available to new `POST /api/tunnel` calls (excludes in-flight reservations). */
  remaining: number
  /** Total registrations not yet successfully committed in the current window (decremented only on a 2xx commit). */
  remainingUses: number
  maxRegistrations: number
  durationMinutes: number
}

export interface OpenTunnelStats {
  available: boolean
  tunnels?: number
  deleted?: number
  bridgesAttached?: number
  tunnelConnections?: number
  jobsPending?: number
  jobsFailed?: number
}

export interface OpenTunnelTunnelView {
  id: string
  hostname: string | null
  status: string
  createdAt: string | null
  certExpiresAt: string | null
  disabled: boolean
  disabledAt: number | null
  activeBridges: number
  name: string | null
  online: boolean
}

export interface OpenTunnelStatus {
  enabled: boolean
  host: string | null
  publicUrl: string | null
  configured: boolean
  adminConfigured: boolean
  registration: OpenTunnelRegistrationStatus
  stats: OpenTunnelStats
  tunnels: OpenTunnelTunnelView[]
  activeBridges: number
}

export interface OpenTunnelGateOptions {
  publicUrl: string
  opencodeHost?: string
  store: Store
  logger: Logger
  resolveClientAddress?: (req: IncomingMessage) => string
}

interface RegistrationWindow {
  expiresAt: number
  remainingUses: number
  /** Number of in-flight `POST /api/tunnel` calls already reserved against this window. */
  reservedUses: number
  maxRegistrations: number
  durationMinutes: number
}

function closedRegistrationStatus(): OpenTunnelRegistrationStatus {
  return { open: false, expiresAt: null, remainingMs: 0, remaining: 0, remainingUses: 0, maxRegistrations: 0, durationMinutes: 0 }
}

interface BridgePair {
  client: WebSocket
  upstream: WebSocket
  kicked: boolean
  cleanup: () => void
  kick: () => void
}

export function normalizeOpenTunnelHost(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid DSH_SERVER_OPENTUNNEL_HOST: expected a bare hostname.')
  const host = value.trim().toLowerCase()
  if (!host || host.length > 253 || !HOST_PATTERN.test(host)) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_HOST: expected a bare hostname without scheme, port or path.')
  }
  return host
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const octets = match.slice(1).map(Number)
  if (octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function isAllowedUpstreamHost(host: string): boolean {
  const lower = host.toLowerCase()
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]') return true
  if (isPrivateIpv4(lower)) return true
  return !lower.includes('.') && !lower.includes(':') && SINGLE_LABEL_PATTERN.test(lower)
}

export function normalizeOpenTunnelUpstreamUrl(value: unknown): URL {
  if (typeof value !== 'string') throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: expected an http:// URL.')
  const trimmed = value.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: expected an http:// URL.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: malformed URL.')
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: only plain http:// is allowed for the internal upstream.')
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: must be an http:// origin without credentials, path, query or fragment.')
  }
  if (parsed.port !== '') {
    const port = Number(parsed.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: invalid port.')
    }
  }
  if (!isAllowedUpstreamHost(parsed.hostname)) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_UPSTREAM_URL: host must be loopback, RFC1918 private IPv4 or a single-label Docker service name.')
  }
  return parsed
}

function normalizeOpenTunnelPublicUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid DSH_SERVER_OPENTUNNEL_PUBLIC_URL: expected an HTTP(S) origin.')
  const trimmed = value.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_PUBLIC_URL: expected an HTTP(S) origin.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_PUBLIC_URL: malformed URL.')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid DSH_SERVER_OPENTUNNEL_PUBLIC_URL: must be an HTTP(S) origin.')
  }
  return parsed.origin
}

export function normalizeOpenTunnelConfig(
  config: OpenTunnelConfig,
  options: { publicUrl: string; opencodeHost?: string },
): NormalizedOpenTunnelConfig {
  const host = normalizeOpenTunnelHost(config.host)
  const publicOrigin = new URL(options.publicUrl)
  if (host === publicOrigin.hostname.toLowerCase()) {
    throw new Error('DSH_SERVER_OPENTUNNEL_HOST must differ from the hostname of DSH_SERVER_PUBLIC_URL.')
  }
  const opencodeHost = options.opencodeHost?.trim().toLowerCase()
  if (opencodeHost && opencodeHost === host) {
    throw new Error('DSH_SERVER_OPENTUNNEL_HOST must differ from DSH_SERVER_OPENCODE_HOST.')
  }
  if (typeof config.upstreamUrl !== 'string' || config.upstreamUrl.trim() === '') {
    throw new Error('DSH_SERVER_OPENTUNNEL_UPSTREAM_URL is required when DSH_SERVER_OPENTUNNEL_HOST is set.')
  }
  const upstreamUrl = normalizeOpenTunnelUpstreamUrl(config.upstreamUrl)
  let adminToken: string | undefined
  if (config.adminToken !== undefined && config.adminToken !== null) {
    if (typeof config.adminToken !== 'string') throw new Error('Invalid DSH_SERVER_OPENTUNNEL_ADMIN_TOKEN.')
    const trimmed = config.adminToken.trim()
    if (trimmed !== '') {
      if (trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new Error('Invalid DSH_SERVER_OPENTUNNEL_ADMIN_TOKEN.')
      }
      adminToken = trimmed
    }
  }
  const publicUrl = config.publicUrl?.trim()
    ? normalizeOpenTunnelPublicUrl(config.publicUrl)
    : `${publicOrigin.protocol}//${host}`
  return {
    host,
    upstreamUrl,
    ...(adminToken ? { adminToken } : {}),
    publicUrl,
  }
}

export function parseOpenTunnelConfigFromEnv(
  env: Record<string, string | undefined>,
  options: { publicUrl: string; opencodeHost?: string },
): OpenTunnelConfig | undefined {
  const hostRaw = env.DSH_SERVER_OPENTUNNEL_HOST
  if (typeof hostRaw !== 'string' || hostRaw.trim() === '') return undefined
  const host = normalizeOpenTunnelHost(hostRaw)
  const upstreamRaw = env.DSH_SERVER_OPENTUNNEL_UPSTREAM_URL
  if (typeof upstreamRaw !== 'string' || upstreamRaw.trim() === '') {
    throw new Error('DSH_SERVER_OPENTUNNEL_UPSTREAM_URL is required when DSH_SERVER_OPENTUNNEL_HOST is set.')
  }
  const upstream = normalizeOpenTunnelUpstreamUrl(upstreamRaw)
  const adminRaw = env.DSH_SERVER_OPENTUNNEL_ADMIN_TOKEN
  const publicRaw = env.DSH_SERVER_OPENTUNNEL_PUBLIC_URL
  const config: OpenTunnelConfig = {
    host,
    upstreamUrl: upstream.origin,
    ...(typeof adminRaw === 'string' && adminRaw.trim() !== '' ? { adminToken: adminRaw.trim() } : {}),
    ...(typeof publicRaw === 'string' && publicRaw.trim() !== '' ? { publicUrl: publicRaw.trim() } : {}),
  }
  normalizeOpenTunnelConfig(config, options)
  return config
}

export function disabledOpenTunnelStatus(): OpenTunnelStatus {
  return {
    enabled: false,
    host: null,
    publicUrl: null,
    configured: false,
    adminConfigured: false,
    registration: closedRegistrationStatus(),
    stats: { available: false },
    tunnels: [],
    activeBridges: 0,
  }
}

function requestPathname(rawUrl: string | undefined): string {
  if (typeof rawUrl !== 'string' || rawUrl === '') return '/'
  const end = rawUrl.search(/[?#]/)
  const path = end === -1 ? rawUrl : rawUrl.slice(0, end)
  return path.startsWith('/') ? path : `/${path}`
}

function safeDecode(value: string): string {
  let current = value
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(current)
      if (next === current) break
      current = next
    } catch {
      break
    }
  }
  return current
}

/** Case, duplicate-slash, dot-segment and percent-decoding normalized check for public `/api/admin*`. */
export function isPublicAdminPath(rawUrl: string | undefined): boolean {
  const pathname = requestPathname(rawUrl)
  const decoded = safeDecode(pathname).replace(/\\/g, '/').toLowerCase()
  const stack: string[] = []
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack[0] === 'api' && stack[1] === 'admin'
}

function decodedPathSegments(rawUrl: string | undefined): string[] {
  const pathname = requestPathname(rawUrl)
  return pathname.split('/').filter(segment => segment !== '').map(segment => {
    try { return decodeURIComponent(segment) } catch { return segment }
  })
}

function isRegistrationRequest(method: string | undefined, segments: readonly string[]): boolean {
  return method === 'POST'
    && segments.length === 2
    && segments[0]!.toLowerCase() === 'api'
    && segments[1]!.toLowerCase() === 'tunnel'
}

function tunnelIdFromPathSegments(segments: readonly string[]): string | undefined {
  if (segments.length < 3) return undefined
  if (segments[0]!.toLowerCase() !== 'api' || segments[1]!.toLowerCase() !== 'tunnel') return undefined
  return segments[2]
}

function isAllowedProxyPath(segments: readonly string[]): boolean {
  if (segments.length === 0) return false
  const first = segments[0]!.toLowerCase()
  if (segments.length === 1 && (first === 'health' || first === 'openapi.json')) return true
  return first === 'api' && segments[1]?.toLowerCase() === 'tunnel'
}

function safeControlFreeString(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null
  if (/[\u0000-\u001f\u007f]/.test(value) || !pattern.test(value)) return null
  return value
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function parseStats(raw: unknown): OpenTunnelStats | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const source = raw as Record<string, unknown>
  const fields: Array<[string, keyof Omit<OpenTunnelStats, 'available'>]> = [
    ['tunnels', 'tunnels'],
    ['deleted', 'deleted'],
    ['bridges_attached', 'bridgesAttached'],
    ['tunnel_connections', 'tunnelConnections'],
    ['jobs_pending', 'jobsPending'],
    ['jobs_failed', 'jobsFailed'],
  ]
  const stats: OpenTunnelStats = { available: true }
  for (const [from, to] of fields) {
    const number = safeNumber(source[from])
    if (number !== undefined) stats[to] = number
  }
  return stats
}

type SanitizedExportRecord = Omit<OpenTunnelTunnelView, 'disabled' | 'disabledAt' | 'activeBridges' | 'name' | 'online'>

function sanitizeExportRecords(raw: unknown): SanitizedExportRecord[] {
  if (raw === null || typeof raw !== 'object') return []
  const records = (raw as { records?: unknown }).records
  if (!Array.isArray(records)) return []
  const result: SanitizedExportRecord[] = []
  for (const entry of records) {
    if (entry === null || typeof entry !== 'object') continue
    const record = (entry as { record?: unknown }).record
    if (record === null || typeof record !== 'object') continue
    const fields = record as Record<string, unknown>
    const id = safeControlFreeString(fields.id, OPEN_TUNNEL_ID_PATTERN)
    if (!id) continue
    // Deleted tunnels stay in the export for restores, but are not active registrations in the UI.
    if (typeof fields.deletedAt === 'string' && fields.deletedAt !== '') continue
    const hostname = safeControlFreeString(fields.hostname, /^[A-Za-z0-9.-]{1,253}$/)
    const status = safeControlFreeString(fields.state, /^[a-z][a-z0-9_-]{0,31}$/i) ?? 'offline'
    const createdAt = safeControlFreeString(fields.createdAt, /^[A-Za-z0-9:.+-]{1,64}$/)
    let certExpiresAt: string | null = null
    const certificate = fields.certificate
    if (certificate !== null && typeof certificate === 'object') {
      const certState = (certificate as Record<string, unknown>).state
      if (certState !== null && typeof certState === 'object') {
        const expiry = (certState as Record<string, unknown>).expiry
        if (typeof expiry === 'string' && expiry.length <= 64 && /^[A-Za-z0-9:.+-]+$/.test(expiry)) {
          certExpiresAt = expiry
        }
      }
    }
    result.push({ id, hostname, status, createdAt, certExpiresAt })
  }
  return result
}

function normalizeClientIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const mapped = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  return mapped || undefined
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(value)
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
      'Cache-Control': 'no-store',
    })
    res.end(body)
  } catch {
    res.destroy()
  }
}

function writeErrorJson(res: ServerResponse, status: number, code: string, message: string): void {
  writeJson(res, status, { error: { code, message } })
}

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: { code, message } })
  const reason = STATUS_CODES[status] ?? 'Error'
  const response = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Cache-Control: no-store',
    'Connection: close',
    '',
    body,
  ].join('\r\n')
  try {
    socket.end(response)
  } catch {
    socket.destroy()
  }
}

export class OpenTunnelGate {
  readonly config: NormalizedOpenTunnelConfig
  private readonly store: Store
  private readonly logger: Logger
  private readonly resolveClientAddress?: (req: IncomingMessage) => string
  private readonly clientWss: WebSocketServer
  private readonly upgradeProtocols = new WeakMap<IncomingMessage, string | false>()
  private readonly bridges = new Map<string, Set<BridgePair>>()
  private readonly pendingUpstreams = new Set<WebSocket>()
  private registration: RegistrationWindow | null = null
  private closed = false

  constructor(config: OpenTunnelConfig, options: OpenTunnelGateOptions) {
    this.config = normalizeOpenTunnelConfig(config, {
      publicUrl: options.publicUrl,
      ...(options.opencodeHost ? { opencodeHost: options.opencodeHost } : {}),
    })
    this.store = options.store
    this.logger = options.logger
    this.resolveClientAddress = options.resolveClientAddress
    this.clientWss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      autoPong: false,
      maxPayload: OPEN_TUNNEL_WS_MAX_PAYLOAD,
      handleProtocols: (protocols, req) => {
        const selected = this.upgradeProtocols.get(req)
        return selected && protocols.has(selected) ? selected : false
      },
    })
  }

  handlesHost(hostHeader: string | undefined): boolean {
    return hostWithoutPort(hostHeader) === this.config.host
  }

  private clientIp(req: IncomingMessage): string | undefined {
    if (this.resolveClientAddress) {
      try {
        const resolved = this.resolveClientAddress(req)
        if (resolved) return resolved
      } catch {
        // Fall back to the socket peer; never echo proxy headers or values.
      }
    }
    return normalizeClientIp(req.socket.remoteAddress ?? undefined)
  }

  private withForwardedHeaders(headers: Record<string, string | string[]>, clientIp: string | undefined): void {
    if (!clientIp) return
    headers['x-forwarded-for'] = clientIp
    headers['cf-connecting-ip'] = clientIp
  }

  private safeProxyPath(rawUrl: string | undefined): string | null {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 8192) return null
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null
    if (/[\u0000-\u001f\u007f]/.test(rawUrl) || rawUrl.includes('#')) return null
    return rawUrl
  }

  /** HTTP entry point for requests routed by the OpenTunnel hostname. */
  handleHttp(req: IncomingMessage, res: ServerResponse): void {
    try {
      if (this.closed) {
        writeErrorJson(res, 503, 'SERVICE_UNAVAILABLE', 'OpenTunnel gateway is shutting down')
        return
      }
      if (isPublicAdminPath(req.url)) {
        this.logger.debug('open_tunnel_admin_blocked', { method: req.method ?? 'unknown' })
        writeErrorJson(res, 404, 'METHOD_NOT_FOUND', 'Not found')
        return
      }
      const segments = decodedPathSegments(req.url)
      if (isRegistrationRequest(req.method, segments)) {
        void this.handleRegistration(req, res)
        return
      }
      const tunnelId = tunnelIdFromPathSegments(segments)
      if (tunnelId !== undefined && this.store.isOpenTunnelRevoked(tunnelId)) {
        this.logger.info('open_tunnel_tunnel_blocked', { tunnelId: OPEN_TUNNEL_ID_PATTERN.test(tunnelId) ? tunnelId : 'invalid', reason: 'revoked' })
        writeErrorJson(res, 403, 'TUNNEL_REVOKED', 'This tunnel has been revoked')
        return
      }
      if (tunnelId !== undefined && this.store.isOpenTunnelDisabled(tunnelId)) {
        this.logger.info('open_tunnel_tunnel_blocked', { tunnelId: OPEN_TUNNEL_ID_PATTERN.test(tunnelId) ? tunnelId : 'invalid' })
        writeErrorJson(res, 403, 'TUNNEL_DISABLED', 'This tunnel has been disabled')
        return
      }
      if (!isAllowedProxyPath(segments)) {
        writeErrorJson(res, 404, 'METHOD_NOT_FOUND', 'Not found')
        return
      }
      const path = this.safeProxyPath(req.url)
      if (!path) {
        writeErrorJson(res, 400, 'INVALID_MESSAGE', 'Invalid request target')
        return
      }
      this.proxyHttp(req, res, path)
    } catch {
      if (!res.headersSent && !res.destroyed) writeErrorJson(res, 500, 'INTERNAL_ERROR', 'OpenTunnel gateway failed')
    }
  }

  private async handleRegistration(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const window = this.reserveRegistration()
    if (!window) {
      this.logger.info('open_tunnel_registration_blocked')
      writeErrorJson(res, 403, 'REGISTRATION_CLOSED', 'OpenTunnel registration is currently closed')
      req.resume()
      return
    }
    // One reservation per in-flight request; commit consumes the slot only on
    // an upstream 2xx, release returns it on every failure/abort path. `finish`
    // is idempotent and always cleans `window.reservedUses` first; window
    // identity and expiry are checked before touching any window state.
    let settled = false
    const finish = (committed: boolean) => {
      if (settled) return
      settled = true
      window.reservedUses = Math.max(0, window.reservedUses - 1)
      if (this.registration !== window) return
      if (Date.now() >= window.expiresAt) {
        this.registration = null
        this.logger.info('open_tunnel_registration_closed', { reason: 'expired' })
        return
      }
      if (!committed) return
      window.remainingUses = Math.max(0, window.remainingUses - 1)
      this.logger.info('open_tunnel_registration_used', { remainingUses: window.remainingUses })
      if (window.remainingUses <= 0) {
        this.registration = null
        this.logger.info('open_tunnel_registration_closed', { reason: 'used' })
      }
    }
    let proxyReq: ReturnType<typeof httpRequest> | undefined
    let responseReceived = false
    const abortInFlight = () => {
      finish(false)
      if (proxyReq !== undefined && !proxyReq.destroyed) {
        try { proxyReq.destroy() } catch { /* ignore */ }
      }
    }
    req.on('aborted', abortInFlight)
    req.on('error', abortInFlight)
    req.on('close', () => { if (!req.complete) abortInFlight() })
    res.on('error', abortInFlight)
    res.on('close', () => { if (!res.writableEnded) abortInFlight() })
    const path = this.safeProxyPath(req.url)
    if (!path) {
      finish(false)
      writeErrorJson(res, 400, 'INVALID_MESSAGE', 'Invalid request target')
      req.resume()
      return
    }
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > OPEN_TUNNEL_REGISTRATION_BODY_LIMIT) {
      this.logger.warn('open_tunnel_registration_body_too_large')
      finish(false)
      writeErrorJson(res, 413, 'FRAME_TOO_LARGE', 'Request body too large')
      req.resume()
      return
    }
    const chunks: Buffer[] = []
    let length = 0
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        length += buffer.length
        if (length > OPEN_TUNNEL_REGISTRATION_BODY_LIMIT) {
          this.logger.warn('open_tunnel_registration_body_too_large')
          finish(false)
          writeErrorJson(res, 413, 'FRAME_TOO_LARGE', 'Request body too large')
          req.resume()
          return
        }
        chunks.push(buffer)
      }
    } catch {
      finish(false)
      if (!res.headersSent && !res.destroyed) writeErrorJson(res, 400, 'INVALID_MESSAGE', 'Invalid request body')
      return
    }
    const body = Buffer.concat(chunks)
    const target = this.config.upstreamUrl
    const headers = forwardHttpRequestHeaders(req.headers as Record<string, string | string[] | undefined>)
    this.withForwardedHeaders(headers, this.clientIp(req))
    try {
      proxyReq = httpRequest({
        protocol: 'http:',
        hostname: target.hostname,
        port: target.port || 80,
        path,
        method: 'POST',
        headers: headers as OutgoingHttpHeaders,
      }, upstreamRes => {
        responseReceived = true
        const status = upstreamRes.statusCode ?? 502
        finish(status >= 200 && status < 300)
        const responseHeaders = forwardResponseHeaders(upstreamRes.headers as Record<string, string | string[] | undefined>)
        try {
          res.writeHead(status, upstreamRes.statusMessage, responseHeaders as OutgoingHttpHeaders)
        } catch {
          upstreamRes.destroy()
          res.destroy()
          return
        }
        upstreamRes.on('error', () => { finish(false); res.destroy() })
        upstreamRes.on('end', () => { finish(false) })
        upstreamRes.on('close', () => { finish(false) })
        res.on('close', () => upstreamRes.destroy())
        upstreamRes.pipe(res)
      })
    } catch {
      finish(false)
      writeErrorJson(res, 502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable')
      return
    }
    proxyReq.on('error', () => {
      finish(false)
      if (!res.headersSent && !res.destroyed) writeErrorJson(res, 502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable')
      else res.destroy()
    })
    proxyReq.on('close', () => { if (!responseReceived) finish(false) })
    proxyReq.end(body)
  }

  private proxyHttp(req: IncomingMessage, res: ServerResponse, path: string): void {
    const target = this.config.upstreamUrl
    const headers = forwardHttpRequestHeaders(req.headers as Record<string, string | string[] | undefined>)
    this.withForwardedHeaders(headers, this.clientIp(req))
    let proxyReq: ReturnType<typeof httpRequest>
    try {
      proxyReq = httpRequest({
        protocol: 'http:',
        hostname: target.hostname,
        port: target.port || 80,
        path,
        method: req.method ?? 'GET',
        headers: headers as OutgoingHttpHeaders,
      }, upstreamRes => {
        const status = upstreamRes.statusCode ?? 502
        const responseHeaders = forwardResponseHeaders(upstreamRes.headers as Record<string, string | string[] | undefined>)
        try {
          res.writeHead(status, upstreamRes.statusMessage, responseHeaders as OutgoingHttpHeaders)
        } catch {
          upstreamRes.destroy()
          res.destroy()
          return
        }
        upstreamRes.on('error', () => res.destroy())
        res.on('close', () => upstreamRes.destroy())
        upstreamRes.pipe(res)
      })
    } catch {
      writeErrorJson(res, 502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable')
      return
    }
    proxyReq.on('error', () => {
      if (!res.headersSent && !res.destroyed) writeErrorJson(res, 502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable')
      else res.destroy()
    })
    req.on('aborted', () => proxyReq.destroy())
    req.on('error', () => proxyReq.destroy())
    req.pipe(proxyReq)
  }

  /** WebSocket upgrade entry point for `/api/tunnel/:id/connect` on the OpenTunnel hostname. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      rejectUpgrade(socket, 503, 'SERVICE_UNAVAILABLE', 'OpenTunnel gateway is shutting down')
      return
    }
    if (isPublicAdminPath(req.url)) {
      rejectUpgrade(socket, 404, 'METHOD_NOT_FOUND', 'Not found')
      return
    }
    const segments = decodedPathSegments(req.url)
    if (
      segments.length !== 4
      || segments[0]!.toLowerCase() !== 'api'
      || segments[1]!.toLowerCase() !== 'tunnel'
      || segments[3]!.toLowerCase() !== 'connect'
      || segments[2] === ''
    ) {
      rejectUpgrade(socket, 404, 'METHOD_NOT_FOUND', 'Unknown tunnel endpoint')
      return
    }
    const id = segments[2]!
    if (req.method !== 'GET') {
      rejectUpgrade(socket, 405, 'METHOD_NOT_ALLOWED', 'Expected GET upgrade')
      return
    }
    if (this.store.isOpenTunnelRevoked(id)) {
      this.logger.info('open_tunnel_tunnel_blocked', { tunnelId: OPEN_TUNNEL_ID_PATTERN.test(id) ? id : 'invalid', kind: 'websocket', reason: 'revoked' })
      rejectUpgrade(socket, 403, 'TUNNEL_REVOKED', 'This tunnel has been revoked')
      return
    }
    if (this.store.isOpenTunnelDisabled(id)) {
      this.logger.info('open_tunnel_tunnel_blocked', { tunnelId: OPEN_TUNNEL_ID_PATTERN.test(id) ? id : 'invalid', kind: 'websocket' })
      rejectUpgrade(socket, 403, 'TUNNEL_DISABLED', 'This tunnel has been disabled')
      return
    }
    const offeredHeader = req.headers['sec-websocket-protocol']
    const offered: string[] = []
    for (const value of Array.isArray(offeredHeader) ? offeredHeader : offeredHeader ? [offeredHeader] : []) {
      for (const item of value.split(',')) {
        const protocol = item.trim()
        if (protocol && !offered.includes(protocol) && offered.length < OPEN_TUNNEL_MAX_SUBPROTOCOLS) offered.push(protocol)
      }
    }
    const headers = forwardWebSocketRequestHeaders(req.headers as Record<string, string | string[] | undefined>)
    delete headers['sec-websocket-protocol']
    this.withForwardedHeaders(headers, this.clientIp(req))
    const forwardedHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) {
      forwardedHeaders[key] = Array.isArray(value) ? value.join(', ') : value
    }
    const wsUrl = new URL(this.config.upstreamUrl.origin)
    wsUrl.protocol = 'ws:'
    wsUrl.pathname = `/api/tunnel/${encodeURIComponent(id)}/connect`
    const options: ClientOptions = {
      headers: forwardedHeaders,
      perMessageDeflate: false,
      autoPong: false,
      followRedirects: false,
      handshakeTimeout: OPEN_TUNNEL_UPGRADE_HANDSHAKE_TIMEOUT_MS,
      maxPayload: OPEN_TUNNEL_WS_MAX_PAYLOAD,
    }
    let upstream: WebSocket
    try {
      upstream = offered.length > 0 ? new WebSocket(wsUrl, offered, options) : new WebSocket(wsUrl, options)
    } catch {
      rejectUpgrade(socket, 502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable')
      return
    }
    this.pendingUpstreams.add(upstream)
    let settled = false
    const onClientClose = () => {
      if (settled) return
      settled = true
      this.pendingUpstreams.delete(upstream)
      try { upstream.terminate() } catch { /* ignore */ }
    }
    socket.once('close', onClientClose)
    socket.once('error', onClientClose)
    const removePendingListeners = () => {
      socket.off('close', onClientClose)
      socket.off('error', onClientClose)
      this.pendingUpstreams.delete(upstream)
    }
    const fail = (status: number, code: string, message: string) => {
      if (settled) return
      settled = true
      removePendingListeners()
      try { upstream.terminate() } catch { /* ignore */ }
      this.logger.warn('open_tunnel_upstream_upgrade_failed', { status })
      rejectUpgrade(socket, status, code, message)
    }
    upstream.once('unexpected-response', (_request, response) => {
      const status = response.statusCode
      response.resume()
      const code = status !== undefined && status >= 400 && status <= 599 ? status : 502
      fail(code, 'TUNNEL_UPSTREAM_ERROR', 'OpenTunnel upstream rejected the WebSocket upgrade')
    })
    upstream.once('error', () => fail(502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream is unavailable'))
    upstream.once('close', () => {
      if (!settled) fail(502, 'UPSTREAM_UNAVAILABLE', 'OpenTunnel upstream closed before upgrade')
    })
    upstream.once('open', () => {
      if (settled) return
      if (this.closed) {
        fail(503, 'SERVICE_UNAVAILABLE', 'OpenTunnel gateway is shutting down')
        return
      }
      if (this.store.isOpenTunnelRevoked(id)) {
        fail(403, 'TUNNEL_REVOKED', 'This tunnel has been revoked')
        return
      }
      if (this.store.isOpenTunnelDisabled(id)) {
        fail(403, 'TUNNEL_DISABLED', 'This tunnel has been disabled')
        return
      }
      settled = true
      removePendingListeners()
      const selected = upstream.protocol || offered.find(protocol => protocol === OPEN_TUNNEL_SUBPROTOCOL) || offered[0]
      this.upgradeProtocols.set(req, selected ?? false)
      try {
        this.clientWss.handleUpgrade(req, socket, head, clientWs => {
          if (this.closed || this.store.isOpenTunnelRevoked(id) || this.store.isOpenTunnelDisabled(id)) {
            try { clientWs.terminate() } catch { /* ignore */ }
            try { upstream.terminate() } catch { /* ignore */ }
            return
          }
          this.bindBridge(id, clientWs, upstream)
        })
      } catch {
        try { upstream.terminate() } catch { /* ignore */ }
        rejectUpgrade(socket, 400, 'INVALID_MESSAGE', 'Invalid WebSocket upgrade')
      }
    })
  }

  private bindBridge(id: string, clientWs: WebSocket, upstreamWs: WebSocket): void {
    let set = this.bridges.get(id)
    if (!set) {
      set = new Set()
      this.bridges.set(id, set)
    }
    let finished = false
    const pair: BridgePair = {
      client: clientWs,
      upstream: upstreamWs,
      kicked: false,
      cleanup: () => {
        if (finished) return
        finished = true
        set!.delete(pair)
        if (set!.size === 0 && this.bridges.get(id) === set) this.bridges.delete(id)
        try { clientWs.terminate() } catch { /* ignore */ }
        try { upstreamWs.terminate() } catch { /* ignore */ }
      },
      kick: () => {
        if (pair.kicked) return
        pair.kicked = true
        if (finished) return
        finished = true
        set!.delete(pair)
        if (set!.size === 0 && this.bridges.get(id) === set) this.bridges.delete(id)
        try { clientWs.close(4003, 'TUNNEL_DISABLED') } catch { try { clientWs.terminate() } catch { /* ignore */ } }
        try { upstreamWs.close(4003, 'TUNNEL_DISABLED') } catch { try { upstreamWs.terminate() } catch { /* ignore */ } }
        const timer = setTimeout(() => {
          try { clientWs.terminate() } catch { /* ignore */ }
          try { upstreamWs.terminate() } catch { /* ignore */ }
        }, OPEN_TUNNEL_KICK_GRACE_MS)
        timer.unref()
      },
    }
    set.add(pair)
    this.logger.info('open_tunnel_bridge_connected', { tunnelId: OPEN_TUNNEL_ID_PATTERN.test(id) ? id : 'invalid', protocol: upstreamWs.protocol || null })

    const forward = (source: WebSocket, target: WebSocket) => {
      source.on('message', (data, isBinary) => {
        if (target.readyState !== WebSocket.OPEN) return
        try {
          target.send(rawDataToBuffer(data), { binary: isBinary })
        } catch {
          pair.cleanup()
        }
      })
      source.on('ping', data => {
        if (target.readyState !== WebSocket.OPEN) return
        try { target.ping(data) } catch { pair.cleanup() }
      })
      source.on('pong', data => {
        if (target.readyState !== WebSocket.OPEN) return
        try { target.pong(data) } catch { pair.cleanup() }
      })
      source.on('error', () => pair.cleanup())
      source.on('close', (code, reason) => {
        if (finished) return
        finished = true
        set!.delete(pair)
        if (set!.size === 0 && this.bridges.get(id) === set) this.bridges.delete(id)
        if (target.readyState === WebSocket.OPEN) {
          try { target.close(normalizeWireCloseCode(code), truncateCloseReason(reason.toString('utf8'))) } catch { try { target.terminate() } catch { /* ignore */ } }
        }
      })
    }
    forward(clientWs, upstreamWs)
    forward(upstreamWs, clientWs)
  }

  activeBridgeCount(id: string): number {
    return this.bridges.get(id)?.size ?? 0
  }

  totalActiveBridges(): number {
    let total = 0
    for (const set of this.bridges.values()) total += set.size
    return total
  }

  private activeRegistration(now = Date.now()): RegistrationWindow | null {
    const window = this.registration
    if (!window) return null
    if (window.expiresAt <= now || window.remainingUses <= 0) {
      this.registration = null
      this.logger.info('open_tunnel_registration_closed', { reason: window.expiresAt <= now ? 'expired' : 'used' })
      return null
    }
    return window
  }

  /** Atomically reserve one registration slot for an in-flight `POST /api/tunnel`. */
  private reserveRegistration(now = Date.now()): RegistrationWindow | null {
    const window = this.activeRegistration(now)
    if (!window) return null
    if (window.remainingUses - window.reservedUses <= 0) return null
    window.reservedUses += 1
    return window
  }

  registrationStatus(now = Date.now()): OpenTunnelRegistrationStatus {
    const window = this.activeRegistration(now)
    if (!window) return closedRegistrationStatus()
    const remaining = Math.max(0, window.remainingUses - window.reservedUses)
    return {
      open: true,
      expiresAt: window.expiresAt,
      remainingMs: Math.max(0, window.expiresAt - now),
      remaining,
      remainingUses: window.remainingUses,
      maxRegistrations: window.maxRegistrations,
      durationMinutes: window.durationMinutes,
    }
  }

  setRegistration(options: { open: boolean; durationMinutes?: number; maxRegistrations?: number }): OpenTunnelRegistrationStatus {
    if (!options.open) {
      this.registration = null
      this.logger.info('open_tunnel_registration_closed')
      return this.registrationStatus()
    }
    const durationMinutes = options.durationMinutes ?? 2
    const maxRegistrations = options.maxRegistrations ?? 1
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 60) {
      throw new Error('durationMinutes must be an integer between 1 and 60.')
    }
    if (!Number.isInteger(maxRegistrations) || maxRegistrations < 1 || maxRegistrations > 10) {
      throw new Error('maxRegistrations must be an integer between 1 and 10.')
    }
    const now = Date.now()
    this.registration = {
      expiresAt: now + durationMinutes * 60_000,
      remainingUses: maxRegistrations,
      reservedUses: 0,
      maxRegistrations,
      durationMinutes,
    }
    this.logger.info('open_tunnel_registration_opened', { durationMinutes, maxRegistrations })
    return this.registrationStatus(now)
  }

  async setTunnelDisabled(id: string, disabled: boolean): Promise<{ id: string; disabled: boolean; disabledAt: number | null; activeBridges: number }> {
    if (!OPEN_TUNNEL_ID_PATTERN.test(id)) throw new Error('Invalid tunnel ID.')
    if (this.store.isOpenTunnelRevoked(id)) throw new ApiError('TUNNEL_REVOKED', 403)
    if (!disabled) {
      await this.store.setOpenTunnelDisabled(id, null)
      const activeBridges = this.activeBridgeCount(id)
      this.logger.info('open_tunnel_enabled', { tunnelId: id })
      return { id, disabled: false, disabledAt: null, activeBridges }
    }
    const disabledAt = Date.now()
    await this.store.setOpenTunnelDisabled(id, disabledAt)
    const kicked = this.closeBridgesForTunnel(id)
    this.logger.info('open_tunnel_disabled', { tunnelId: id, kickedBridges: kicked })
    return { id, disabled: true, disabledAt, activeBridges: 0 }
  }

  /** Permanently revoke a tunnel ID and immediately close its active proxy WebSocket bridges. */
  async revokeTunnel(id: string): Promise<void> {
    if (!OPEN_TUNNEL_ID_PATTERN.test(id)) throw new Error('Invalid tunnel ID.')
    await this.store.revokeOpenTunnel(id)
    const kicked = this.closeBridgesForTunnel(id)
    this.logger.info('open_tunnel_revoked', { tunnelId: id, kickedBridges: kicked })
  }

  private closeBridgesForTunnel(id: string): number {
    const set = this.bridges.get(id)
    if (!set) return 0
    const entries = [...set]
    for (const pair of entries) pair.kick()
    return entries.length
  }

  private async adminRequest(path: '/api/admin/stats' | '/api/admin/export', maxBytes: number): Promise<unknown | undefined> {
    if (!this.config.adminToken) return undefined
    let response: Response
    try {
      const url = new URL(path, this.config.upstreamUrl.origin)
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.adminToken}`,
          'content-type': 'application/json',
        },
        body: '{}',
        redirect: 'manual',
        signal: AbortSignal.timeout(OPEN_TUNNEL_ADMIN_TIMEOUT_MS),
      })
    } catch {
      return undefined
    }
    try {
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return undefined
      }
      const contentLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined)
        return undefined
      }
      const reader = response.body?.getReader()
      if (!reader) return undefined
      const chunks: Uint8Array[] = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          return undefined
        }
        chunks.push(value)
      }
      const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
      return JSON.parse(bytes.toString('utf8')) as unknown
    } catch {
      return undefined
    }
  }

  private mergedTunnels(exportRaw: unknown): OpenTunnelTunnelView[] {
    const disabled = this.store.disabledOpenTunnelIds()
    const revoked = this.store.revokedOpenTunnelIds()
    const merged = new Map<string, OpenTunnelTunnelView>()
    for (const record of sanitizeExportRecords(exportRaw)) {
      if (Object.hasOwn(revoked, record.id)) continue
      const isDisabled = Object.hasOwn(disabled, record.id)
      const activeBridges = isDisabled ? 0 : this.activeBridgeCount(record.id)
      const online = !isDisabled && (activeBridges > 0 || record.status === 'online')
      merged.set(record.id, {
        ...record,
        status: isDisabled ? 'disabled' : record.status,
        disabled: isDisabled,
        disabledAt: isDisabled ? disabled[record.id]! : null,
        activeBridges,
        name: this.store.getOpenTunnelName(record.id) ?? null,
        online,
      })
    }
    for (const [id, disabledAt] of Object.entries(disabled)) {
      if (merged.has(id) || Object.hasOwn(revoked, id)) continue
      merged.set(id, {
        id,
        hostname: null,
        status: 'disabled',
        createdAt: null,
        certExpiresAt: null,
        disabled: true,
        disabledAt,
        activeBridges: 0,
        name: this.store.getOpenTunnelName(id) ?? null,
        online: false,
      })
    }
    return [...merged.values()].sort((left, right) => {
      if (left.disabled !== right.disabled) return left.disabled ? 1 : -1
      return (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.id.localeCompare(right.id)
    })
  }

  async status(): Promise<OpenTunnelStatus> {
    const [statsRaw, exportRaw] = await Promise.all([
      this.adminRequest('/api/admin/stats', OPEN_TUNNEL_ADMIN_LIMIT),
      this.adminRequest('/api/admin/export', OPEN_TUNNEL_ADMIN_LIMIT),
    ])
    const parsedStats = parseStats(statsRaw)
    return {
      enabled: true,
      host: this.config.host,
      publicUrl: this.config.publicUrl,
      configured: true,
      adminConfigured: Boolean(this.config.adminToken),
      registration: this.registrationStatus(),
      stats: parsedStats ?? { available: false },
      tunnels: this.mergedTunnels(exportRaw),
      activeBridges: this.totalActiveBridges(),
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.registration = null
    const all: BridgePair[] = []
    for (const set of this.bridges.values()) all.push(...set)
    this.bridges.clear()
    for (const pair of all) {
      try { pair.client.terminate() } catch { /* ignore */ }
      try { pair.upstream.terminate() } catch { /* ignore */ }
    }
    for (const upstream of this.pendingUpstreams) {
      try { upstream.terminate() } catch { /* ignore */ }
    }
    this.pendingUpstreams.clear()
    try { this.clientWss.close() } catch { /* ignore */ }
  }
}
