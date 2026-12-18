import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { z } from 'zod'
import type { Logger } from './logger.js'

export const TUNNEL_SERVICES = ['opencode'] as const
export type TunnelService = (typeof TUNNEL_SERVICES)[number]
export const TUNNEL_WS_PATH = '/ws/v1/tunnel'
export const PROXY_KEY_HEADER = 'x-dsh-proxy-key'
export const PROXY_KEY_HEADER_LABEL = 'X-DSH-Proxy-Key'

export const MAX_TUNNEL_STREAMS = 256
export const MAX_HTTP_BODY_BYTES = 50 * 1024 * 1024
export const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024
export const MAX_TUNNEL_FRAME_BYTES = 24 * 1024 * 1024
const MAX_HTTP_CHUNK_BYTES = 256 * 1024
const MAX_HTTP_CHUNK_FRAME_BYTES = 1024 * 1024
const MAX_HTTP_URL_LENGTH = 65_536
const MAX_WS_QUEUED_FRAMES = 64
const HELLO_TIMEOUT_MS = 5000
const WS_OPEN_TIMEOUT_MS = 15_000
const MAX_PENDING_AGENT_SOCKETS = 16
const MAX_AUTH_HELLO_BYTES = 4096
const TUNNEL_UPGRADE_RATE_LIMIT = 30
const TUNNEL_UPGRADE_RATE_WINDOW_MS = 60_000
const MAX_UPGRADE_RATE_BUCKETS = 4096
const AGENT_REPLACE_GRACE_MS = 500
export const MAX_TUNNEL_BUFFERED_BYTES = 8 * 1024 * 1024

export interface TunnelConfig {
  /** Shared secret for `/ws/v1/tunnel`; at least 16 characters when enabled. */
  secret: string
  opencodeHost?: string
  opencodePort?: number
  opencodeBindHost?: string
  opencodePublicUrl?: string
  opencodeProxyKey?: string
  /** Optional request-body cap override (tests use a small value; default 50 MiB). */
  maxRequestBodyBytes?: number
}

export interface NormalizedTunnelConfig {
  secret: string
  opencode: {
    enabled: boolean
    host?: string
    port?: number
    bindHost: string
    publicUrl: string | null
    proxyKey?: string
  }
}

export interface TunnelStatusItem {
  service: TunnelService
  enabled: boolean
  online: boolean
  agentName: string | null
  connectedAt: number | null
  publicUrl: string | null
  proxyHeaderRequired: boolean
  proxyHeaderName: string | null
}

export function disabledTunnelStatus(): TunnelStatusItem[] {
  return [{
    service: 'opencode',
    enabled: false,
    online: false,
    agentName: null,
    connectedAt: null,
    publicUrl: null,
    proxyHeaderRequired: false,
    proxyHeaderName: null,
  }]
}

/** Constant-time comparison after fixed-size hashing so length differences do not leak. */
export function secureEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = createHash('sha256').update(a, 'utf8').digest()
  const right = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(left, right)
}

export function normalizeTunnelHost(value: string): string {
  const host = value.trim().toLowerCase()
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  if (!host || host.length > 253 || !new RegExp(`^${label}(?:\\.${label})*$`).test(host)) {
    throw new Error('Invalid DSH_SERVER_OPENCODE_HOST: expected a bare hostname without scheme, port or path.')
  }
  return host
}

/** Strips control characters and caps the label shown in management UI/logs. */
export function sanitizeAgentName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  if (!cleaned) return null
  return Array.from(cleaned).slice(0, 64).join('')
}

export function hostWithoutPort(hostHeader: string | undefined): string | null {
  if (typeof hostHeader !== 'string') return null
  const raw = hostHeader.trim().toLowerCase()
  if (!raw) return null
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 1 ? raw.slice(1, end) : null
  }
  const first = raw.indexOf(':')
  const last = raw.lastIndexOf(':')
  if (first !== -1 && first !== last) return raw // unbracketed IPv6 literal
  return first === -1 ? raw : raw.slice(0, first)
}

export function normalizeTunnelConfig(
  config: TunnelConfig,
  options: { publicUrl: string; defaultBindHost?: string },
): NormalizedTunnelConfig {
  if (typeof config.secret !== 'string' || config.secret.length < 16) {
    throw new Error('DSH_SERVER_TUNNEL_SECRET must be at least 16 characters when the tunnel is enabled.')
  }
  const opencodeHost = config.opencodeHost?.trim() ? normalizeTunnelHost(config.opencodeHost) : undefined
  if (opencodeHost) {
    const publicHostname = new URL(options.publicUrl).hostname.toLowerCase()
    if (opencodeHost === publicHostname) {
      throw new Error('DSH_SERVER_OPENCODE_HOST must differ from the hostname of DSH_SERVER_PUBLIC_URL.')
    }
  }
  let opencodePort: number | undefined
  if (config.opencodePort !== undefined && config.opencodePort !== null) {
    const port = typeof config.opencodePort === 'number' ? config.opencodePort : Number(config.opencodePort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid DSH_SERVER_OPENCODE_PORT: expected an integer between 1 and 65535.')
    }
    opencodePort = port
  }
  const bindHost = (config.opencodeBindHost ?? options.defaultBindHost ?? '127.0.0.1').trim()
  if (!bindHost || /[\s/]/.test(bindHost)) throw new Error('Invalid DSH_SERVER_OPENCODE_BIND_HOST.')
  let publicUrl: string | null = null
  const explicitPublicUrl = config.opencodePublicUrl?.trim()
  if (explicitPublicUrl) {
    let parsed: URL
    try {
      parsed = new URL(explicitPublicUrl)
    } catch {
      throw new Error('DSH_SERVER_OPENCODE_PUBLIC_URL must be an HTTP(S) origin.')
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('DSH_SERVER_OPENCODE_PUBLIC_URL must be an HTTP(S) origin.')
    }
    publicUrl = parsed.origin
  } else if (opencodeHost) {
    const scheme = new URL(options.publicUrl).protocol
    publicUrl = `${scheme}//${opencodeHost}`
  } else if (opencodePort) {
    publicUrl = `http://localhost:${opencodePort}`
  }
  let proxyKey: string | undefined
  if (config.opencodeProxyKey !== undefined && config.opencodeProxyKey !== null && config.opencodeProxyKey !== '') {
    if (typeof config.opencodeProxyKey !== 'string' || config.opencodeProxyKey.length > 512 || /[\r\n]/.test(config.opencodeProxyKey)) {
      throw new Error('Invalid DSH_SERVER_OPENCODE_PROXY_KEY.')
    }
    proxyKey = config.opencodeProxyKey
  }
  return {
    secret: config.secret,
    opencode: {
      enabled: Boolean(opencodeHost || opencodePort),
      ...(opencodeHost ? { host: opencodeHost } : {}),
      ...(opencodePort !== undefined ? { port: opencodePort } : {}),
      bindHost,
      publicUrl,
      ...(proxyKey ? { proxyKey } : {}),
    },
  }
}

export function parseTunnelConfigFromEnv(
  env: Record<string, string | undefined>,
  options: { publicUrl: string; defaultBindHost: string },
): TunnelConfig | undefined {
  const secret = env.DSH_SERVER_TUNNEL_SECRET
  const host = env.DSH_SERVER_OPENCODE_HOST
  const portRaw = env.DSH_SERVER_OPENCODE_PORT
  const bindHost = env.DSH_SERVER_OPENCODE_BIND_HOST
  const publicUrl = env.DSH_SERVER_OPENCODE_PUBLIC_URL
  const proxyKey = env.DSH_SERVER_OPENCODE_PROXY_KEY
  const configured = [secret, host, portRaw, bindHost, publicUrl, proxyKey]
    .some(value => typeof value === 'string' && value.trim() !== '')
  if (!configured) return undefined
  let opencodePort: number | undefined
  if (typeof portRaw === 'string' && portRaw.trim() !== '') {
    const parsed = Number(portRaw.trim())
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error('Invalid DSH_SERVER_OPENCODE_PORT: expected an integer between 1 and 65535.')
    }
    opencodePort = parsed
  }
  const config: TunnelConfig = {
    secret: secret ?? '',
    ...(host?.trim() ? { opencodeHost: host.trim() } : {}),
    ...(opencodePort !== undefined ? { opencodePort } : {}),
    opencodeBindHost: bindHost?.trim() || options.defaultBindHost,
    ...(publicUrl?.trim() ? { opencodePublicUrl: publicUrl.trim() } : {}),
    ...(proxyKey && proxyKey !== '' ? { opencodeProxyKey: proxyKey } : {}),
  }
  normalizeTunnelConfig(config, options)
  return config
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const WS_HANDSHAKE_HEADERS = new Set([
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
])

function connectionTokens(input: Record<string, string | string[] | undefined>): Set<string> {
  const tokens = new Set<string>()
  for (const key of ['connection', 'proxy-connection']) {
    const value = input[key]
    const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
    for (const item of list) {
      for (const token of item.split(',')) {
        const name = token.trim().toLowerCase()
        if (name) tokens.add(name)
      }
    }
  }
  return tokens
}

function sanitizeHeaders(
  input: Record<string, string | string[] | undefined>,
  drop: ReadonlySet<string>,
  connectionList: ReadonlySet<string>,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    const name = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(name) || drop.has(name) || connectionList.has(name)) continue
    result[name] = Array.isArray(value) ? [...value] : value
  }
  return result
}

/** Exact cookie-name match: drop only `dsh_session`, keep every other OpenCode cookie. */
export function stripDshSessionCookie(header: string): string {
  const kept: string[] = []
  for (const part of header.split(';')) {
    const item = part.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    const name = (eq === -1 ? item : item.slice(0, eq)).trim().toLowerCase()
    if (name === 'dsh_session') continue
    kept.push(item)
  }
  return kept.join('; ')
}

function stripDshSessionCookies(headers: Record<string, string | string[]>): void {
  const cookie = headers.cookie
  if (cookie === undefined) return
  const strip = (value: string) => stripDshSessionCookie(value)
  if (Array.isArray(cookie)) {
    const next = cookie.map(strip).filter(value => value !== '')
    if (next.length === 0) delete headers.cookie
    else headers.cookie = next.length === 1 ? next[0]! : next
    return
  }
  const next = strip(cookie)
  if (next === '') delete headers.cookie
  else headers.cookie = next
}

function isDshSessionSetCookie(value: string): boolean {
  const eq = value.indexOf('=')
  const name = (eq === -1 ? value : value.slice(0, eq)).trim().toLowerCase()
  return name === 'dsh_session'
}

function stripProxyKeyFromAccessControlRequestHeaders(headers: Record<string, string | string[]>): void {
  const value = headers['access-control-request-headers']
  if (value === undefined) return
  const filter = (entry: string): string => entry
    .split(',')
    .map(token => token.trim())
    .filter(token => token !== '' && token.toLowerCase() !== PROXY_KEY_HEADER)
    .join(', ')
  if (Array.isArray(value)) {
    const next = value.map(filter).filter(entry => entry !== '')
    if (next.length === 0) delete headers['access-control-request-headers']
    else headers['access-control-request-headers'] = next
  } else {
    const next = filter(value)
    if (next === '') delete headers['access-control-request-headers']
    else headers['access-control-request-headers'] = next
  }
}

function headerText(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(', ')
  return ''
}

function appendHeaderToken(headers: Record<string, string | string[]>, name: string, token: string): void {
  const current = headers[name]
  const values = current === undefined ? [] : Array.isArray(current) ? current : [current]
  const hasToken = values.some(value => value
    .split(',')
    .some(item => item.trim().toLowerCase() === token.toLowerCase()))
  if (hasToken) return
  headers[name] = values.length === 0 ? token : `${values.join(', ')}, ${token}`
}

/** Forwarded HTTP request headers: preserve Host/Origin/Auth/Cookie, drop hop-by-hop, proxy key and management cookie. */
export function forwardHttpRequestHeaders(input: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const result = sanitizeHeaders(input, new Set([PROXY_KEY_HEADER]), connectionTokens(input))
  stripDshSessionCookies(result)
  stripProxyKeyFromAccessControlRequestHeaders(result)
  return result
}

/** Forwarded WebSocket upgrade headers: keep subprotocol and custom OpenCode headers. */
export function forwardWebSocketRequestHeaders(input: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const drop = new Set([PROXY_KEY_HEADER, ...WS_HANDSHAKE_HEADERS])
  const result = sanitizeHeaders(input, drop, connectionTokens(input))
  stripDshSessionCookies(result)
  return result
}

/** Response headers keep Cache-Control/X-Accel-Buffering/no-transform and OpenCode Set-Cookie, filtering management cookies. */
export function forwardResponseHeaders(input: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const drop = new Set([PROXY_KEY_HEADER])
  const result = sanitizeHeaders(input, drop, connectionTokens(input))
  const setCookie = result['set-cookie']
  if (setCookie !== undefined) {
    const filter = (entry: string) => !isDshSessionSetCookie(entry)
    if (Array.isArray(setCookie)) {
      const next = setCookie.filter(filter)
      if (next.length === 0) delete result['set-cookie']
      else result['set-cookie'] = next.length === 1 ? next[0]! : next
    } else if (!filter(setCookie)) {
      delete result['set-cookie']
    }
  }
  return result
}

export function isCorsPreflightRequest(req: IncomingMessage): boolean {
  return req.method === 'OPTIONS'
    && typeof req.headers.origin === 'string'
    && req.headers.origin.trim() !== ''
    && headerText(req.headers['access-control-request-method']).trim() !== ''
}

export function accessControlRequestsProxyKey(headers: Record<string, string | string[] | undefined>): boolean {
  return headerText(headers['access-control-request-headers'])
    .split(',')
    .some(token => token.trim().toLowerCase() === PROXY_KEY_HEADER)
}

export function allowProxyKeyForPreflightResponse(
  headers: Record<string, string | string[]>,
  declaredProxyKey: boolean,
): Record<string, string | string[]> {
  if (!declaredProxyKey) return headers
  if (headers['access-control-allow-origin'] === undefined) return headers
  appendHeaderToken(headers, 'access-control-allow-headers', PROXY_KEY_HEADER_LABEL)
  return headers
}

export function validateForwardPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_HTTP_URL_LENGTH) return null
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null
  if (rawUrl.includes('#')) return null
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) return null
  return rawUrl
}

export function rawDataToBuffer(data: RawData | Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data as ArrayBuffer)
}

export function normalizeWireCloseCode(code: unknown): number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 1000
  if (code === 1005) return 1000
  if (code === 1006 || code === 1015) return 1011
  if (code >= 1000 && code <= 1014 && code !== 1004) return code
  if (code >= 3000 && code <= 4999) return code
  return 1000
}

export function truncateCloseReason(reason: unknown): string {
  if (typeof reason !== 'string' || reason === '') return ''
  let result = ''
  for (const char of reason) {
    if (Buffer.byteLength(result + char, 'utf8') > 123) break
    result += char
  }
  return result
}

export interface ReverseTunnelGatewayOptions {
  publicUrl: string
  defaultBindHost?: string
  logger: Logger
  heartbeatIntervalMs: number
  heartbeatDisconnectMs: number
  /** Reuse the server's trusted-proxy-aware client IP resolver for tunnel upgrade limits. */
  resolveClientAddress?: (req: IncomingMessage) => string
}

interface HttpTunnelStream {
  kind: 'http'
  streamId: string
  agent: AgentConnection
  req: IncomingMessage
  res: ServerResponse
  headSent: boolean
  ended: boolean
  cleaned: boolean
  bodyBytes: number
  preflight: boolean
  preflightDeclaresProxyKey: boolean
}

interface QueuedWsFrame {
  binary: boolean
  data: Buffer
}

interface WsTunnelStream {
  kind: 'ws'
  streamId: string
  agent: AgentConnection
  req: IncomingMessage
  socket: Duplex
  head: Buffer
  state: 'opening' | 'open'
  cleaned: boolean
  clientWs?: WebSocket
  openTimer?: NodeJS.Timeout
  queued: QueuedWsFrame[]
  queuedBytes: number
}

type TunnelStream = HttpTunnelStream | WsTunnelStream

interface AgentConnection {
  ws: WebSocket
  service: TunnelService
  name: string | null
  connectedAt: number
  lastPong: number
  pendingNonces: string[]
  streams: Map<string, TunnelStream>
  cleaned: boolean
}

interface WsUpgradeMeta {
  protocol?: string
  headers?: Record<string, string | string[]>
}

const headersSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]))
const streamIdSchema = z.string().min(1).max(128)

const helloFrameSchema = z.object({
  type: z.literal('tunnel.hello'),
  service: z.string().min(1).max(32),
  secret: z.string().min(1).max(1024),
  name: z.string().min(1).max(128).optional(),
}).strict()

const pongFrameSchema = z.object({ type: z.literal('pong'), nonce: z.string().min(1).max(128) }).strict()

const httpResHeadSchema = z.object({
  type: z.literal('http.res.head'),
  streamId: streamIdSchema,
  status: z.number().int().min(100).max(599),
  statusMessage: z.string().max(256).optional(),
  headers: headersSchema,
}).strict()

const httpChunkSchema = z.object({
  type: z.union([z.literal('http.res.chunk'), z.literal('http.req.chunk')]),
  streamId: streamIdSchema,
  data: z.string().max(MAX_HTTP_CHUNK_FRAME_BYTES),
}).strict()

const streamEndSchema = z.object({
  type: z.union([z.literal('http.res.end'), z.literal('http.req.end')]),
  streamId: streamIdSchema,
}).strict()

const abortFrameSchema = z.object({ type: z.literal('http.abort'), streamId: streamIdSchema }).strict()

const wsOpenedSchema = z.object({
  type: z.literal('ws.opened'),
  streamId: streamIdSchema,
  protocol: z.string().max(256).optional(),
  headers: headersSchema.optional(),
}).strict()

const wsOpenErrorSchema = z.object({
  type: z.literal('ws.open.error'),
  streamId: streamIdSchema,
  status: z.number().int().min(400).max(599),
}).strict()

const wsFrameSchema = z.object({
  type: z.literal('ws.frame'),
  streamId: streamIdSchema,
  binary: z.boolean(),
  data: z.string().max(MAX_TUNNEL_FRAME_BYTES - 4096),
}).strict()

const wsCloseSchema = z.object({
  type: z.literal('ws.close'),
  streamId: streamIdSchema,
  code: z.number().int().min(1000).max(4999),
  reason: z.string().max(1024).optional(),
}).strict()

type AgentFrame =
  | z.infer<typeof pongFrameSchema>
  | z.infer<typeof httpResHeadSchema>
  | z.infer<typeof httpChunkSchema>
  | z.infer<typeof streamEndSchema>
  | z.infer<typeof abortFrameSchema>
  | z.infer<typeof wsOpenedSchema>
  | z.infer<typeof wsOpenErrorSchema>
  | z.infer<typeof wsFrameSchema>
  | z.infer<typeof wsCloseSchema>

function parseAgentFrame(raw: RawData, isBinary: boolean): AgentFrame | null {
  if (isBinary) return null
  let value: unknown
  try {
    value = JSON.parse(rawDataToBuffer(raw).toString('utf8'))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || typeof (value as { type?: unknown }).type !== 'string') return null
  try {
    switch ((value as { type: string }).type) {
      case 'pong': return pongFrameSchema.parse(value)
      case 'http.res.head': return httpResHeadSchema.parse(value)
      case 'http.res.chunk':
      case 'http.req.chunk': return httpChunkSchema.parse(value)
      case 'http.res.end':
      case 'http.req.end': return streamEndSchema.parse(value)
      case 'http.abort': return abortFrameSchema.parse(value)
      case 'ws.opened': return wsOpenedSchema.parse(value)
      case 'ws.open.error': return wsOpenErrorSchema.parse(value)
      case 'ws.frame': return wsFrameSchema.parse(value)
      case 'ws.close': return wsCloseSchema.parse(value)
      default: return null
    }
  } catch {
    return null
  }
}

function writeJson(res: ServerResponse, status: number, code: string, message: string): void {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify({ error: { code, message } })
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

export class ReverseTunnelGateway {
  readonly config: NormalizedTunnelConfig
  private readonly logger: Logger
  private readonly publicOrigin: string
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatDisconnectMs: number
  private readonly resolveClientAddress?: (req: IncomingMessage) => string
  private readonly maxRequestBodyBytes: number
  private readonly upgradeRateBuckets = new Map<string, { count: number; resetAt: number }>()
  private readonly agents = new Map<TunnelService, AgentConnection>()
  private readonly pendingAgents = new Set<WebSocket>()
  private readonly authWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_TUNNEL_FRAME_BYTES })
  private readonly proxyWss: WebSocketServer
  private readonly proxyUpgradeMeta = new WeakMap<IncomingMessage, WsUpgradeMeta>()
  private readonly heartbeat: NodeJS.Timeout
  private standalone?: Server
  private closed = false

  constructor(config: TunnelConfig, options: ReverseTunnelGatewayOptions) {
    this.config = normalizeTunnelConfig(config, {
      publicUrl: options.publicUrl,
      defaultBindHost: options.defaultBindHost,
    })
    this.logger = options.logger
    this.publicOrigin = new URL(options.publicUrl).origin
    this.heartbeatIntervalMs = options.heartbeatIntervalMs
    this.heartbeatDisconnectMs = options.heartbeatDisconnectMs
    this.resolveClientAddress = options.resolveClientAddress
    const bodyLimit = config.maxRequestBodyBytes
    this.maxRequestBodyBytes = typeof bodyLimit === 'number' && Number.isInteger(bodyLimit) && bodyLimit > 0
      ? bodyLimit
      : MAX_HTTP_BODY_BYTES
    this.proxyWss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: MAX_WS_MESSAGE_BYTES,
      handleProtocols: (protocols: Set<string>, req: IncomingMessage) => {
        const selected = this.proxyUpgradeMeta.get(req)?.protocol
        return selected && protocols.has(selected) ? selected : false
      },
    })
    this.proxyWss.on('headers', (headers: string[], req: IncomingMessage) => {
      const extra = this.proxyUpgradeMeta.get(req)?.headers
      if (!extra) return
      for (const [key, value] of Object.entries(extra)) {
        const name = key.toLowerCase()
        if (
          name === 'sec-websocket-protocol' || name === 'sec-websocket-accept' || name === 'upgrade'
          || name === 'connection' || name === 'transfer-encoding' || name === 'content-length'
        ) continue
        const values = Array.isArray(value) ? value : [value]
        for (const item of values) headers.push(`${name}: ${item.replace(/[\r\n]/g, '')}`)
      }
    })
    if (this.config.opencode.port !== undefined) {
      this.standalone = createServer({ requestTimeout: 0 }, (req, res) => {
        this.handleHttp(req, res)
      })
      this.standalone.on('clientError', (_error, socket) => {
        if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      })
      this.standalone.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        this.handleUpgrade(req, socket, head)
      })
    }
    this.heartbeat = setInterval(() => this.heartbeatTick(), this.heartbeatIntervalMs)
    this.heartbeat.unref()
  }

  get standaloneServer(): Server | undefined {
    return this.standalone
  }

  async listen(): Promise<void> {
    const port = this.config.opencode.port
    if (!this.standalone || port === undefined || this.closed) return
    const server = this.standalone
    if (!server.listening) {
      server.requestTimeout = 0
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        this.logger.info('tunnel_listener_started', { service: 'opencode', port })
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, this.config.opencode.bindHost)
    })
  }

  status(): TunnelStatusItem[] {
    const agent = this.agents.get('opencode')
    const cfg = this.config.opencode
    return [{
      service: 'opencode',
      enabled: cfg.enabled,
      online: Boolean(agent && !agent.cleaned),
      agentName: agent && !agent.cleaned ? agent.name : null,
      connectedAt: agent && !agent.cleaned ? agent.connectedAt : null,
      publicUrl: cfg.publicUrl,
      proxyHeaderRequired: Boolean(cfg.proxyKey),
      proxyHeaderName: cfg.proxyKey ? PROXY_KEY_HEADER_LABEL : null,
    }]
  }

  handlesHost(hostHeader: string | undefined): boolean {
    const host = this.config.opencode.host
    if (!host || !this.config.opencode.enabled) return false
    return hostWithoutPort(hostHeader) === host
  }

  /** Called by Gateway for exact `/ws/v1/tunnel` upgrade requests. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      rejectUpgrade(socket, 503, 'TUNNEL_CLOSED', 'Tunnel service is shutting down')
      return
    }
    if (req.url !== TUNNEL_WS_PATH) {
      rejectUpgrade(socket, 404, 'METHOD_NOT_FOUND', 'Unknown tunnel endpoint')
      return
    }
    let clientIp: string
    try {
      const resolved = this.resolveClientAddress
        ? this.resolveClientAddress(req)
        : (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '').toLowerCase()
      clientIp = resolved || 'unknown'
    } catch {
      this.logger.warn('tunnel_upgrade_rejected', { reason: 'invalid_client_address' })
      rejectUpgrade(socket, 400, 'INVALID_MESSAGE', 'Invalid client address')
      return
    }
    if (!this.allowTunnelUpgrade(clientIp)) {
      this.logger.warn('tunnel_upgrade_rejected', { reason: 'rate_limited' })
      rejectUpgrade(socket, 429, 'RATE_LIMITED', 'Too many tunnel connection attempts')
      return
    }
    const requestOrigin = req.headers.origin
    if (requestOrigin && requestOrigin !== this.publicOrigin) {
      this.logger.warn('tunnel_upgrade_rejected', { reason: 'origin_mismatch', hasOrigin: true })
      rejectUpgrade(socket, 403, 'AUTH_INVALID', 'Origin mismatch')
      return
    }
    if (this.pendingAgents.size >= MAX_PENDING_AGENT_SOCKETS) {
      this.logger.warn('tunnel_upgrade_rejected', { reason: 'pending_limit', pending: this.pendingAgents.size })
      rejectUpgrade(socket, 503, 'RATE_LIMITED', 'Too many pending tunnel handshakes')
      return
    }
    this.authWss.handleUpgrade(req, socket, head, ws => this.acceptAgent(ws))
  }

  private allowTunnelUpgrade(clientIp: string): boolean {
    const now = Date.now()
    if (this.upgradeRateBuckets.size >= MAX_UPGRADE_RATE_BUCKETS) {
      for (const [key, entry] of this.upgradeRateBuckets) {
        if (entry.resetAt <= now) this.upgradeRateBuckets.delete(key)
      }
      if (this.upgradeRateBuckets.size >= MAX_UPGRADE_RATE_BUCKETS) {
        const oldest = this.upgradeRateBuckets.keys().next().value as string | undefined
        if (oldest !== undefined) this.upgradeRateBuckets.delete(oldest)
      }
    }
    const existing = this.upgradeRateBuckets.get(clientIp)
    if (!existing || existing.resetAt <= now) {
      this.upgradeRateBuckets.set(clientIp, { count: 1, resetAt: now + TUNNEL_UPGRADE_RATE_WINDOW_MS })
      return true
    }
    existing.count += 1
    return existing.count <= TUNNEL_UPGRADE_RATE_LIMIT
  }

  /** Called by Gateway when an upgrade request arrived through the OpenCode host route. */
  forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.handleUpgrade(req, socket, head)
  }

  private acceptAgent(ws: WebSocket): void {
    this.pendingAgents.add(ws)
    let authenticated = false
    let authFailed = false
    let agent: AgentConnection | undefined
    const failAuth = (reason: string, closeReason = 'AUTH_INVALID') => {
      if (authenticated || authFailed) return
      authFailed = true
      this.logger.warn('tunnel_auth_failed', { reason })
      try { ws.close(4001, closeReason) } catch { ws.terminate() }
    }
    const timeout = setTimeout(() => {
      if (authenticated) return
      failAuth('hello_timeout', 'HELLO_TIMEOUT')
    }, HELLO_TIMEOUT_MS)
    timeout.unref()

    const cleanupPending = () => {
      clearTimeout(timeout)
      this.pendingAgents.delete(ws)
    }

    ws.on('error', error => {
      this.logger.debug('tunnel_agent_socket_error', { errorName: error instanceof Error ? error.name : 'Error' })
      if (ws.readyState === WebSocket.OPEN) return
      ws.terminate()
    })
    ws.on('close', code => {
      cleanupPending()
      if (agent) this.finalizeAgent(agent, { code })
      else this.logger.debug('tunnel_agent_closed_before_auth', { code })
    })
    ws.on('message', (raw, isBinary) => {
      if (!agent) {
        if (authenticated || authFailed) return
        const rawBuffer = rawDataToBuffer(raw)
        if (rawBuffer.length > MAX_AUTH_HELLO_BYTES) {
          failAuth('hello_too_large')
          return
        }
        if (isBinary) {
          failAuth('binary_hello')
          return
        }
        let hello: z.infer<typeof helloFrameSchema>
        try {
          hello = helloFrameSchema.parse(JSON.parse(rawBuffer.toString('utf8')))
        } catch {
          failAuth('invalid_hello')
          return
        }
        if (!TUNNEL_SERVICES.includes(hello.service as TunnelService)) {
          failAuth('unsupported_service')
          return
        }
        if (!secureEqual(hello.secret, this.config.secret)) {
          failAuth('invalid_secret')
          return
        }
        authenticated = true
        cleanupPending()
        const service = hello.service as TunnelService
        const previous = this.agents.get(service)
        if (previous) {
          this.finalizeAgent(previous, { code: 4003, reason: 'CONNECTION_REPLACED' })
          this.agents.delete(service)
        }
        const name = sanitizeAgentName(hello.name)
        agent = {
          ws,
          service,
          name,
          connectedAt: Date.now(),
          lastPong: Date.now(),
          pendingNonces: [],
          streams: new Map(),
          cleaned: false,
        }
        this.agents.set(service, agent)
        this.logger.info('tunnel_connected', { service, hasName: Boolean(name), replaced: Boolean(previous) })
        this.sendFrame(agent, { type: 'tunnel.welcome', service, heartbeatIntervalMs: this.heartbeatIntervalMs })
        return
      }
      const current = agent
      if (current.cleaned) return
      const frame = parseAgentFrame(raw, isBinary)
      if (!frame) {
        this.logger.warn('tunnel_invalid_frame', { service: current.service })
        this.finalizeAgent(current, { code: 4001, reason: 'INVALID_FRAME' })
        return
      }
      this.handleAgentFrame(current, frame)
    })
  }

  private handleAgentFrame(agent: AgentConnection, frame: AgentFrame): void {
    switch (frame.type) {
      case 'pong': {
        const index = agent.pendingNonces.indexOf(frame.nonce)
        if (index === -1) return
        agent.pendingNonces.splice(0, index + 1)
        agent.lastPong = Date.now()
        return
      }
      case 'http.res.head': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'http') return
        this.handleHttpResponseHead(stream, frame.status, frame.statusMessage, frame.headers)
        return
      }
      case 'http.res.chunk':
      case 'http.req.chunk': {
        if (frame.type !== 'http.res.chunk') return
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'http' || stream.cleaned) return
        if (!stream.headSent) {
          this.failHttpStream(stream, agent)
          return
        }
        const data = Buffer.from(frame.data, 'base64')
        if (stream.res.destroyed) {
          this.removeStream(agent, stream)
          this.sendFrame(agent, { type: 'http.abort', streamId: stream.streamId }, true)
          return
        }
        if (stream.res.writableLength > MAX_TUNNEL_BUFFERED_BYTES) {
          this.removeStream(agent, stream)
          this.sendFrame(agent, { type: 'http.abort', streamId: stream.streamId }, true)
          stream.res.destroy()
          return
        }
        try {
          stream.res.write(data)
        } catch {
          this.removeStream(agent, stream)
          this.sendFrame(agent, { type: 'http.abort', streamId: stream.streamId }, true)
          stream.res.destroy()
        }
        return
      }
      case 'http.res.end': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'http' || stream.cleaned) return
        if (!stream.headSent) {
          this.failHttpStream(stream, agent)
          return
        }
        stream.ended = true
        this.removeStream(agent, stream)
        try { stream.res.end() } catch { stream.res.destroy() }
        return
      }
      case 'http.abort': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream) return
        if (stream.kind === 'http') {
          if (!stream.cleaned) {
            this.removeStream(agent, stream)
            if (!stream.headSent && !stream.res.headersSent && !stream.res.destroyed) {
              writeJson(stream.res, 502, 'TUNNEL_ABORTED', 'OpenCode tunnel request was aborted')
            } else {
              stream.res.destroy()
            }
          }
        } else {
          this.abortWsStream(stream, 502, 'TUNNEL_ABORTED')
        }
        return
      }
      case 'ws.opened': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'ws' || stream.cleaned || stream.state !== 'opening') return
        this.handleWsOpened(stream, frame.protocol, frame.headers)
        return
      }
      case 'ws.open.error': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'ws' || stream.cleaned) return
        const status = Number.isInteger(frame.status) && frame.status >= 400 && frame.status <= 599 ? frame.status : 502
        if (stream.state === 'opening') {
          this.removeStream(agent, stream)
          if (stream.openTimer) clearTimeout(stream.openTimer)
          rejectUpgrade(stream.socket, status, 'TUNNEL_UPSTREAM_ERROR', 'OpenCode upstream rejected WebSocket upgrade')
        } else {
          this.abortWsStream(stream, status, 'TUNNEL_UPSTREAM_ERROR')
        }
        return
      }
      case 'ws.frame': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'ws' || stream.cleaned) return
        const data = Buffer.from(frame.data, 'base64')
        if (data.length > MAX_WS_MESSAGE_BYTES) {
          this.removeStream(agent, stream)
          this.sendFrame(agent, { type: 'ws.close', streamId: stream.streamId, code: 1009, reason: 'message too big' })
          this.abortWsStream(stream, 502, 'FRAME_TOO_LARGE')
          return
        }
        if (stream.state === 'opening' || !stream.clientWs) {
          if (stream.queued.length >= MAX_WS_QUEUED_FRAMES || stream.queuedBytes + data.length > MAX_WS_MESSAGE_BYTES) {
            this.removeStream(agent, stream)
            this.sendFrame(agent, { type: 'ws.close', streamId: stream.streamId, code: 1011, reason: 'queue overflow' }, true)
            this.abortWsStream(stream, 502, 'TUNNEL_ABORTED')
            return
          }
          stream.queued.push({ binary: frame.binary, data })
          stream.queuedBytes += data.length
          return
        }
        if (stream.clientWs.bufferedAmount > MAX_TUNNEL_BUFFERED_BYTES) {
          this.removeStream(agent, stream)
          this.sendFrame(agent, { type: 'ws.close', streamId: stream.streamId, code: 1011, reason: 'slow consumer' }, true)
          this.closeClientWs(stream.clientWs, 1011, 'slow consumer')
          return
        }
        this.sendClientWsFrame(stream.clientWs, data, frame.binary)
        return
      }
      case 'ws.close': {
        const stream = agent.streams.get(frame.streamId)
        if (!stream || stream.kind !== 'ws' || stream.cleaned) return
        if (stream.state === 'opening') {
          this.removeStream(agent, stream)
          if (stream.openTimer) clearTimeout(stream.openTimer)
          rejectUpgrade(stream.socket, 502, 'TUNNEL_UPSTREAM_ERROR', 'OpenCode upstream closed the WebSocket')
          return
        }
        this.removeStream(agent, stream)
        this.closeClientWs(stream.clientWs, normalizeWireCloseCode(frame.code), truncateCloseReason(frame.reason))
        return
      }
    }
  }

  private sendFrame(agent: AgentConnection, frame: Record<string, unknown>, allowWhenBackpressured = false): boolean {
    if (agent.ws.readyState !== WebSocket.OPEN) return false
    if (!allowWhenBackpressured && agent.ws.bufferedAmount > MAX_TUNNEL_BUFFERED_BYTES) return false
    try {
      agent.ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  private heartbeatTick(): void {
    if (this.closed) return
    const now = Date.now()
    for (const agent of this.agents.values()) {
      if (agent.cleaned) continue
      if (now - agent.lastPong > this.heartbeatDisconnectMs) {
        this.logger.warn('tunnel_heartbeat_timeout', { service: agent.service })
        this.finalizeAgent(agent, { code: 4008, reason: 'HEARTBEAT_TIMEOUT' })
        continue
      }
      const nonce = randomUUID()
      agent.pendingNonces.push(nonce)
      if (agent.pendingNonces.length > 3) agent.pendingNonces.shift()
      this.sendFrame(agent, { type: 'ping', nonce })
    }
  }

  private finalizeAgent(agent: AgentConnection, close?: { code: number; reason?: string }): void {
    if (agent.cleaned) return
    agent.cleaned = true
    if (this.agents.get(agent.service) === agent) this.agents.delete(agent.service)
    for (const stream of [...agent.streams.values()]) {
      if (stream.kind === 'http') {
        if (!stream.cleaned) {
          this.removeStream(agent, stream)
          if (!stream.headSent && !stream.res.headersSent && !stream.res.destroyed) {
            writeJson(stream.res, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
          } else {
            stream.res.destroy()
          }
        }
      } else if (!stream.cleaned) {
        if (stream.openTimer) clearTimeout(stream.openTimer)
        if (stream.state === 'opening') {
          this.removeStream(agent, stream)
          rejectUpgrade(stream.socket, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
        } else {
          this.removeStream(agent, stream)
          this.closeClientWs(stream.clientWs, 1011, 'tunnel offline')
        }
      }
    }
    agent.streams.clear()
    if (close && agent.ws.readyState === WebSocket.OPEN) {
      try { agent.ws.close(close.code, close.reason) } catch { agent.ws.terminate() }
      const timer = setTimeout(() => {
        if (agent.ws.readyState !== WebSocket.CLOSED) agent.ws.terminate()
      }, AGENT_REPLACE_GRACE_MS)
      timer.unref()
    } else if (close && agent.ws.readyState !== WebSocket.CLOSED) {
      agent.ws.terminate()
    }
    this.logger.info('tunnel_disconnected', { service: agent.service })
  }

  private removeStream(agent: AgentConnection, stream: TunnelStream): void {
    if (stream.cleaned) return
    stream.cleaned = true
    agent.streams.delete(stream.streamId)
  }

  private checkProxyKey(value: string | string[] | undefined): 'ok' | 'missing' | 'invalid' {
    const key = this.config.opencode.proxyKey
    if (!key) return 'ok'
    if (typeof value !== 'string' || value === '') return 'missing'
    return secureEqual(value, key) ? 'ok' : 'invalid'
  }

  public handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const preflight = isCorsPreflightRequest(req)
    const preflightDeclaresProxyKey = preflight
      && accessControlRequestsProxyKey(req.headers as Record<string, string | string[] | undefined>)
    if (!preflight) {
      const proxy = this.checkProxyKey(req.headers[PROXY_KEY_HEADER])
      if (proxy !== 'ok') {
        this.logger.warn('tunnel_proxy_key_rejected', { service: 'opencode', reason: proxy })
        writeJson(res, proxy === 'missing' ? 401 : 403, 'AUTH_INVALID', 'Proxy key required')
        return
      }
    }
    const agent = this.agents.get('opencode')
    if (!this.config.opencode.enabled || !agent || agent.cleaned) {
      writeJson(res, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
      return
    }
    if (agent.streams.size >= MAX_TUNNEL_STREAMS) {
      writeJson(res, 429, 'RATE_LIMITED', 'Too many concurrent tunnel streams')
      return
    }
    req.setTimeout(0)
    res.setTimeout(0)
    req.socket.setTimeout(0)
    res.socket?.setTimeout(0)
    const streamId = randomUUID()
    const stream: HttpTunnelStream = {
      kind: 'http',
      streamId,
      agent,
      req,
      res,
      headSent: false,
      ended: false,
      cleaned: false,
      bodyBytes: 0,
      preflight,
      preflightDeclaresProxyKey,
    }
    agent.streams.set(streamId, stream)
    const headers = forwardHttpRequestHeaders(req.headers as Record<string, string | string[] | undefined>)
    const requestUrl = validateForwardPath(req.url) ?? '/'
    const sent = this.sendFrame(agent, {
      type: 'http.open',
      streamId,
      method: req.method ?? 'GET',
      url: requestUrl,
      headers,
    })
    if (!sent) {
      this.removeStream(agent, stream)
      writeJson(res, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
      return
    }
    res.on('close', () => {
      if (stream.cleaned || stream.ended) return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'http.abort', streamId }, true)
    })
    req.on('aborted', () => {
      if (stream.cleaned) return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'http.abort', streamId }, true)
      if (!res.headersSent && !res.destroyed) writeJson(res, 499, 'TUNNEL_ABORTED', 'Client aborted request')
    })
    req.on('error', () => {
      if (stream.cleaned) return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'http.abort', streamId }, true)
    })
    this.pumpRequestBody(stream)
  }

  private pumpRequestBody(stream: HttpTunnelStream): void {
    const { agent, req, res, streamId } = stream
    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const onData = (rawChunk: Buffer | string) => {
      if (stream.cleaned) {
        cleanup()
        return
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      if (chunk.length === 0) return
      stream.bodyBytes += chunk.length
      if (stream.bodyBytes > this.maxRequestBodyBytes) {
        cleanup()
        this.removeStream(agent, stream)
        this.sendFrame(agent, { type: 'http.abort', streamId }, true)
        writeJson(res, 413, 'FRAME_TOO_LARGE', 'Request body too large')
        req.pause()
        return
      }
      if (!this.sendHttpChunks(agent, streamId, 'http.req.chunk', chunk)) {
        cleanup()
        this.removeStream(agent, stream)
        this.sendFrame(agent, { type: 'http.abort', streamId }, true)
        if (!res.headersSent && !res.destroyed) writeJson(res, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
        req.pause()
      }
    }
    const onEnd = () => {
      cleanup()
      if (stream.cleaned) return
      if (!this.sendFrame(agent, { type: 'http.req.end', streamId })) {
        this.removeStream(agent, stream)
        if (!res.headersSent && !res.destroyed) writeJson(res, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
      }
    }
    const onError = () => {
      cleanup()
      if (stream.cleaned) return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'http.abort', streamId }, true)
      if (!res.headersSent && !res.destroyed) res.destroy()
    }
    const onAborted = () => cleanup()
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  }

  private sendHttpChunks(
    agent: AgentConnection,
    streamId: string,
    type: 'http.req.chunk' | 'http.res.chunk',
    chunk: Buffer,
  ): boolean {
    for (let offset = 0; offset < chunk.length; offset += MAX_HTTP_CHUNK_BYTES) {
      const slice = chunk.subarray(offset, Math.min(offset + MAX_HTTP_CHUNK_BYTES, chunk.length))
      if (!this.sendFrame(agent, { type, streamId, data: slice.toString('base64') })) return false
    }
    return true
  }

  private handleHttpResponseHead(
    stream: HttpTunnelStream,
    status: number,
    statusMessage: string | undefined,
    headers: Record<string, string | string[]>,
  ): void {
    if (stream.cleaned) return
    if (stream.headSent) {
      this.failHttpStream(stream, stream.agent)
      return
    }
    const safeHeaders = forwardResponseHeaders(headers) as OutgoingHttpHeaders
    if (stream.preflight && status >= 200 && status < 300 && this.config.opencode.proxyKey && stream.preflightDeclaresProxyKey) {
      allowProxyKeyForPreflightResponse(safeHeaders as Record<string, string | string[]>, true)
    }
    try {
      if (statusMessage) stream.res.writeHead(status, statusMessage, safeHeaders)
      else stream.res.writeHead(status, safeHeaders)
      stream.res.flushHeaders()
      stream.res.socket?.setNoDelay(true)
      stream.headSent = true
    } catch {
      this.failHttpStream(stream, stream.agent)
    }
  }

  private failHttpStream(stream: HttpTunnelStream, agent: AgentConnection): void {
    if (stream.cleaned) return
    this.removeStream(agent, stream)
    this.sendFrame(agent, { type: 'http.abort', streamId: stream.streamId }, true)
    if (!stream.headSent && !stream.res.headersSent && !stream.res.destroyed) {
      writeJson(stream.res, 502, 'TUNNEL_ERROR', 'OpenCode tunnel response failed')
    } else {
      stream.res.destroy()
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const proxy = this.checkProxyKey(req.headers[PROXY_KEY_HEADER])
    if (proxy !== 'ok') {
      this.logger.warn('tunnel_proxy_key_rejected', { service: 'opencode', reason: proxy, kind: 'websocket' })
      rejectUpgrade(socket, proxy === 'missing' ? 401 : 403, 'AUTH_INVALID', 'Proxy key required')
      return
    }
    const agent = this.agents.get('opencode')
    if (!this.config.opencode.enabled || !agent || agent.cleaned) {
      rejectUpgrade(socket, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
      return
    }
    if (agent.streams.size >= MAX_TUNNEL_STREAMS) {
      rejectUpgrade(socket, 429, 'RATE_LIMITED', 'Too many concurrent tunnel streams')
      return
    }
    const requestUrl = validateForwardPath(req.url)
    if (!requestUrl) {
      rejectUpgrade(socket, 400, 'INVALID_MESSAGE', 'Invalid WebSocket URL')
      return
    }
    const streamId = randomUUID()
    const stream: WsTunnelStream = {
      kind: 'ws',
      streamId,
      agent,
      req,
      socket,
      head,
      state: 'opening',
      cleaned: false,
      queued: [],
      queuedBytes: 0,
    }
    agent.streams.set(streamId, stream)
    const headers = forwardWebSocketRequestHeaders(req.headers as Record<string, string | string[] | undefined>)
    const sent = this.sendFrame(agent, { type: 'ws.open', streamId, url: requestUrl, headers })
    if (!sent) {
      this.removeStream(agent, stream)
      rejectUpgrade(socket, 503, 'HOST_OFFLINE', 'OpenCode tunnel agent is offline')
      return
    }
    stream.openTimer = setTimeout(() => {
      if (stream.cleaned || stream.state !== 'opening') return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'ws.close', streamId, code: 1000, reason: 'open timeout' })
      rejectUpgrade(stream.socket, 504, 'TUNNEL_ERROR', 'OpenCode WebSocket open timed out')
    }, WS_OPEN_TIMEOUT_MS)
    stream.openTimer.unref()
    socket.on('error', () => {
      if (stream.cleaned || stream.state !== 'opening') return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'ws.close', streamId, code: 1000, reason: '' })
    })
    socket.on('close', () => {
      if (stream.cleaned || stream.state !== 'opening') return
      this.removeStream(agent, stream)
      this.sendFrame(agent, { type: 'ws.close', streamId, code: 1000, reason: '' })
    })
  }

  private handleWsOpened(
    stream: WsTunnelStream,
    protocol: string | undefined,
    headers: Record<string, string | string[]> | undefined,
  ): void {
    if (stream.openTimer) clearTimeout(stream.openTimer)
    const meta: WsUpgradeMeta = {}
    if (protocol) meta.protocol = protocol
    if (headers) meta.headers = forwardResponseHeaders(headers)
    this.proxyUpgradeMeta.set(stream.req, meta)
    try {
      this.proxyWss.handleUpgrade(stream.req, stream.socket, stream.head, clientWs => {
        if (stream.cleaned) {
          try { clientWs.terminate() } catch { /* socket already gone */ }
          return
        }
        stream.state = 'open'
        stream.clientWs = clientWs
        clientWs.on('message', (data, isBinary) => {
          if (stream.cleaned) return
          const buffer = rawDataToBuffer(data)
          if (buffer.length > MAX_WS_MESSAGE_BYTES) {
            this.removeStream(stream.agent, stream)
            this.sendFrame(stream.agent, { type: 'ws.close', streamId: stream.streamId, code: 1009, reason: 'message too big' })
            try { clientWs.close(1009, 'message too big') } catch { clientWs.terminate() }
            return
          }
          const sent = this.sendFrame(stream.agent, {
            type: 'ws.frame',
            streamId: stream.streamId,
            binary: isBinary,
            data: buffer.toString('base64'),
          })
          if (!sent) {
            this.removeStream(stream.agent, stream)
            this.sendFrame(stream.agent, {
              type: 'ws.close',
              streamId: stream.streamId,
              code: 1011,
              reason: 'slow consumer',
            }, true)
            try { clientWs.close(1011, 'tunnel backpressure') } catch { clientWs.terminate() }
          }
        })
        clientWs.on('close', (code, reason) => {
          if (stream.cleaned) return
          this.removeStream(stream.agent, stream)
          this.sendFrame(stream.agent, {
            type: 'ws.close',
            streamId: stream.streamId,
            code: normalizeWireCloseCode(code),
            reason: truncateCloseReason(reason.toString()),
          }, true)
        })
        clientWs.on('error', () => {
          try { clientWs.terminate() } catch { /* already closed */ }
        })
        for (const queued of stream.queued.splice(0)) {
          this.sendClientWsFrame(clientWs, queued.data, queued.binary)
        }
        stream.queuedBytes = 0
      })
    } catch {
      this.removeStream(stream.agent, stream)
      this.sendFrame(stream.agent, { type: 'ws.close', streamId: stream.streamId, code: 1011, reason: 'upgrade failed' })
      rejectUpgrade(stream.socket, 502, 'TUNNEL_ERROR', 'WebSocket upgrade failed')
    }
  }

  private sendClientWsFrame(clientWs: WebSocket, data: Buffer, binary: boolean): void {
    if (clientWs.readyState !== WebSocket.OPEN) return
    try {
      clientWs.send(data, { binary })
    } catch {
      try { clientWs.terminate() } catch { /* already closed */ }
    }
  }

  private closeClientWs(clientWs: WebSocket | undefined, code: number, reason: string): void {
    if (!clientWs) return
    if (clientWs.readyState === WebSocket.OPEN) {
      try { clientWs.close(normalizeWireCloseCode(code), reason) } catch { clientWs.terminate() }
    } else if (clientWs.readyState !== WebSocket.CLOSED) {
      try { clientWs.terminate() } catch { /* already closed */ }
    }
  }

  private abortWsStream(stream: WsTunnelStream, status: number, code: string): void {
    if (stream.cleaned) return
    this.removeStream(stream.agent, stream)
    if (stream.openTimer) clearTimeout(stream.openTimer)
    if (stream.state === 'opening') {
      rejectUpgrade(stream.socket, status, code, 'OpenCode tunnel WebSocket failed')
    } else {
      this.closeClientWs(stream.clientWs, 1011, 'tunnel aborted')
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.closeStandalone()
      return
    }
    this.closed = true
    clearInterval(this.heartbeat)
    const agents = [...this.agents.values()]
    for (const agent of agents) {
      this.finalizeAgent(agent, { code: 1001, reason: 'server shutdown' })
    }
    await Promise.all(agents.map(agent => new Promise<void>(resolve => {
      if (agent.ws.readyState === WebSocket.CLOSED) { resolve(); return }
      const timer = setTimeout(() => {
        if (agent.ws.readyState !== WebSocket.CLOSED) agent.ws.terminate()
        resolve()
      }, AGENT_REPLACE_GRACE_MS)
      timer.unref()
      agent.ws.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })))
    for (const ws of [...this.pendingAgents]) {
      try { ws.close(1001, 'server shutdown') } catch { ws.terminate() }
      try { ws.terminate() } catch { /* already closed */ }
    }
    this.pendingAgents.clear()
    this.authWss.close()
    await this.closeStandalone()
  }

  private async closeStandalone(): Promise<void> {
    const server = this.standalone
    if (!server || !server.listening) return
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
