import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import { z } from 'zod'
import { MAX_DEVICE_NAME_LENGTH, deviceRegistrationRequestSchema, deviceRefreshRequestSchema, parseWireJson, registerOwnedRoleRequestSchema } from '@ds-harness-remote/protocol'
import { ApiError, OPEN_TUNNEL_ID_PATTERN, Store, equal, hash, redactPersistError, secret } from './store.js'
import {
  PAIRING_CREATE_RATE_LIMIT,
  PAIRING_MAX_BODY_BYTES,
  PAIRING_REQUEST_RATE_LIMIT,
  PAIRING_RESOLVE_RATE_LIMIT,
  normalizePairingDevice,
  pairingClaimRequestSchema,
  pairingConfirmRequestSchema,
  pairingCreateRequestSchema,
  pairingEmptyRequestSchema,
  pairingResolveRequestSchema,
  rootJsonText,
} from './pairing.js'
import { Gateway } from './gateway.js'
import { P2pSignaling } from './p2p.js'
import { fileP2pHistory, type P2pHistory } from './p2p-history.js'
import { AttentionWebhookDispatcher, type AttentionWebhookOptions } from './attention-webhook.js'
import { buildIceServers, parseIceConfig, type IceConfig } from './ice.js'
import { Logger, type LogLevel } from './logger.js'
import { disabledTunnelStatus, ReverseTunnelGateway, type TunnelConfig } from './tunnel.js'
import {
  disabledOpenTunnelStatus,
  OpenTunnelGate,
  type OpenTunnelConfig,
} from './opentunnel.js'
import {
  FORCE_TERMINATE_GRACE_MS_RANGE,
  HEARTBEAT_DISCONNECT_MS_MAX,
  HELLO_TIMEOUT_MS_RANGE,
  HEARTBEAT_INTERVAL_MS_RANGE,
  MAX_FRAMES_PER_SEC_RANGE,
  normalizeForceTerminateGraceMs,
  normalizeGatewayOptions,
  normalizeHeartbeatDisconnectMs,
  normalizeHeartbeatIntervalMs,
  normalizeHelloTimeoutMs,
  normalizeMaxFramesPerSec,
  parseAttentionWebhookUrl,
} from './config.js'

export interface Config {
  account: string
  password: string
  dataFile: string
  publicUrl: string
  /** Optional static asset root; defaults to the built `dist/public` directory. */
  publicDir?: string
  pairingSecret?: string
  trustedProxyIps?: readonly string[]
  helloTimeoutMs?: number
  webrtcFallbackTimeoutMs?: number
  heartbeatIntervalMs?: number
  heartbeatDisconnectMs?: number
  forceTerminateGraceMs?: number
  maxFramesPerSec?: number
  logLevel?: LogLevel
  ice?: IceConfig
  p2p?: { enabled: boolean; history?: P2pHistory }
  attentionWebhookUrl?: string
  attentionWebhookOptions?: Omit<AttentionWebhookOptions, 'logger'>
  tunnel?: TunnelConfig
  opentunnel?: OpenTunnelConfig
}

/**
 * Timing configuration is normalized in one place (`config.ts`) so the CLI and
 * programmatic callers share the same bounds and fallbacks. These wrappers keep
 * the env-var parsing API used by `main.ts` and the tests, and never echo the
 * offending input in their warnings.
 */
export function parseHelloTimeout(val: string | undefined): number {
  return normalizeHelloTimeoutMs(val)
}

export function parseHeartbeatInterval(val: string | undefined): number {
  return normalizeHeartbeatIntervalMs(val)
}

export function parseHeartbeatDisconnect(val: string | undefined, heartbeatIntervalMs: number = HEARTBEAT_INTERVAL_MS_RANGE.fallback): number {
  return normalizeHeartbeatDisconnectMs(val, heartbeatIntervalMs)
}

export function parseForceTerminateGrace(val: string | undefined): number {
  return normalizeForceTerminateGraceMs(val)
}

export function parseMaxFramesPerSec(val: string | undefined): number {
  return normalizeMaxFramesPerSec(val)
}

export {
  normalizeGatewayOptions,
  normalizeHelloTimeoutMs,
  normalizeHeartbeatIntervalMs,
  normalizeHeartbeatDisconnectMs,
  normalizeForceTerminateGraceMs,
  normalizeMaxFramesPerSec,
  parseAttentionWebhookUrl,
  HELLO_TIMEOUT_MS_RANGE,
  HEARTBEAT_INTERVAL_MS_RANGE,
  HEARTBEAT_DISCONNECT_MS_MAX,
  FORCE_TERMINATE_GRACE_MS_RANGE,
  MAX_FRAMES_PER_SEC_RANGE,
}
export type { GatewayTimingOptions, NormalizedGatewayOptions } from './config.js'

const loginSchema = z.object({ email: z.string().min(1).max(254), password: z.string().min(1).max(1024), rememberDevice: z.boolean().optional() }).strict()
const openTunnelRegistrationSchema = z.object({
  open: z.boolean(),
  durationMinutes: z.number().int().min(1).max(60).optional(),
  maxRegistrations: z.number().int().min(1).max(10).optional(),
}).strict()
const hostManageDeviceRenameSchema = z.object({
  name: z.string().trim().min(1)
    .refine(value => Buffer.byteLength(value) <= MAX_DEVICE_NAME_LENGTH),
}).strict()
const SESSION_TTL_MS = 8 * 3600_000
const REMEMBER_DEVICE_TTL_MS = 30 * 86400_000
const MAX_ACCOUNT_SESSIONS = 256
const publicDir = fileURLToPath(new URL('../dist/public/', import.meta.url))
const COMPRESSIBLE_ASSET_EXTENSIONS = ['.html', '.js', '.css', '.svg', '.json', '.txt']
const STATIC_ROOT_ASSET_PATHS = new Set([
  '/favicon.png',
  '/apple-touch-icon.png',
  '/icon.png',
  '/brand-whale.webp',
  '/landing-atmosphere.webp',
])
interface AssetVariant {
  body: Buffer
  etag: string
}
interface CachedAsset {
  raw: AssetVariant
  br?: AssetVariant
  gzip?: AssetVariant
  compressible: boolean
  contentType: string
}
function assetContentType(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.js')) return 'text/javascript; charset=utf-8'
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8'
  return 'text/html; charset=utf-8'
}
function readAssets(root: string): Map<string, CachedAsset> {
  if (!existsSync(root)) return new Map()
  const base = resolve(root)
  const assets = new Map<string, CachedAsset>()
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    const path = relative(base, file).replaceAll('\\', '/')
    const raw = readFileSync(file)
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16)
    const lower = entry.name.toLowerCase()
    const compressible = COMPRESSIBLE_ASSET_EXTENSIONS.some(extension => lower.endsWith(extension))
    const asset: CachedAsset = {
      raw: { body: raw, etag: `"${digest}"` },
      compressible,
      contentType: assetContentType(entry.name),
    }
    if (compressible && raw.length > 0) {
      const br = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } })
      if (br.length < raw.length) asset.br = { body: br, etag: `"${digest}-br"` }
      const gzip = gzipSync(raw, { level: 9 })
      if (gzip.length < raw.length) asset.gzip = { body: gzip, etag: `"${digest}-gz"` }
    }
    assets.set(path, asset)
  }
  return assets
}
function parseAcceptEncoding(header: string | string[] | undefined): Map<string, number> {
  const weights = new Map<string, number>()
  const raw = Array.isArray(header) ? header.join(',') : header
  if (raw === undefined) return weights
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    const [namePart, ...params] = token.split(';')
    const encoding = namePart!.trim().toLowerCase()
    if (!encoding) continue
    let q = 1
    for (const param of params) {
      const trimmed = param.trim()
      if (!/^q\s*=/iu.test(trimmed)) continue
      const value = Number.parseFloat(trimmed.slice(trimmed.indexOf('=') + 1).trim())
      q = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
      break
    }
    weights.set(encoding, q)
  }
  return weights
}
function selectAssetVariant(header: string | string[] | undefined, asset: CachedAsset): { encoding: 'br' | 'gzip' | 'identity'; variant: AssetVariant } {
  if (!asset.compressible) return { encoding: 'identity', variant: asset.raw }
  const weights = parseAcceptEncoding(header)
  if (weights.size === 0) return { encoding: 'identity', variant: asset.raw }
  const wildcard = weights.get('*')
  const weightOf = (name: string): number => weights.get(name) ?? wildcard ?? 0
  const candidates: Array<{ encoding: 'br' | 'gzip' | 'identity'; q: number; order: number; variant: AssetVariant }> = []
  const brQ = weightOf('br')
  if (brQ > 0 && asset.br) candidates.push({ encoding: 'br', q: brQ, order: 0, variant: asset.br })
  const gzipQ = weightOf('gzip')
  if (gzipQ > 0 && asset.gzip) candidates.push({ encoding: 'gzip', q: gzipQ, order: 1, variant: asset.gzip })
  const identityQ = weights.get('identity') ?? (wildcard ?? 1)
  if (identityQ > 0) candidates.push({ encoding: 'identity', q: identityQ, order: 2, variant: asset.raw })
  candidates.sort((left, right) => right.q - left.q || left.order - right.order)
  const best = candidates[0]
  if (!best) return { encoding: 'identity', variant: asset.raw }
  return { encoding: best.encoding, variant: best.variant }
}
function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch
  const normalize = (value: string) => value.trim().replace(/^W\//iu, '')
  const target = normalize(etag)
  for (const candidate of raw.split(',')) {
    const value = candidate.trim()
    if (!value) continue
    if (value === '*') return true
    if (normalize(value) === target) return true
  }
  return false
}
function staticCacheControl(name: string): string {
  if (name.startsWith('assets/')) return 'public, max-age=31536000, immutable'
  if (name === 'index.html') return 'no-cache'
  return 'public, max-age=86400'
}
function serveStaticAsset(req: IncomingMessage, res: ServerResponse, asset: CachedAsset, name: string): void {
  const { encoding, variant } = selectAssetVariant(req.headers['accept-encoding'], asset)
  const cacheControl = staticCacheControl(name)
  res.setHeader('Cache-Control', cacheControl)
  res.setHeader('Content-Type', asset.contentType)
  if (asset.compressible) res.setHeader('Vary', 'Accept-Encoding')
  res.setHeader('ETag', variant.etag)
  if (etagMatches(req.headers['if-none-match'], variant.etag)) {
    res.statusCode = 304
    res.end()
    return
  }
  if (encoding !== 'identity') res.setHeader('Content-Encoding', encoding)
  res.setHeader('Content-Length', String(variant.body.length))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(variant.body)
}
const PAIRING_PROOF_HEADER_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const PAIRING_JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/iu
function headerValues(req: IncomingMessage, name: string): string[] {
  const values: string[] = []
  const raw = req.rawHeaders
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() === name) values.push(raw[index + 1] ?? '')
  }
  return values
}
function assertPairingJsonContentType(req: IncomingMessage): void {
  const values = headerValues(req, 'content-type')
  if (values.length !== 1 || !PAIRING_JSON_CONTENT_TYPE.test(values[0]!.trim())) {
    throw new ApiError('INVALID_MESSAGE', 415)
  }
}
function pairingProofHeader(req: IncomingMessage, required: boolean): string | undefined {
  const values = headerValues(req, 'x-dsh-pairing-proof')
  if (values.length > 1) throw new ApiError('PAIRING_PROOF_INVALID', 401)
  if (values.length === 0) {
    if (required) throw new ApiError('PAIRING_PROOF_INVALID', 401)
    return undefined
  }
  const value = values[0]!
  if (!PAIRING_PROOF_HEADER_PATTERN.test(value)) throw new ApiError('PAIRING_PROOF_INVALID', 401)
  return value
}
async function pairingBody(req: IncomingMessage): Promise<{ value: unknown; rootText: string }> {
  assertPairingJsonContentType(req)
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > PAIRING_MAX_BODY_BYTES) throw new ApiError('FRAME_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const rootText = rootJsonText(text)
  let value: unknown
  try {
    value = parseWireJson(rootText)
  } catch {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
  return { value, rootText }
}
function pairingParse<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try {
    return schema.parse(value)
  } catch {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
}
const PAIR_GUIDE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>扫码连接</title>
</head>
<body>
<main>
<h1>请使用 DSH-Go 扫描二维码</h1>
<p>本页面仅用于引导。请打开手机上的 DSH-Go 应用，使用其中的扫码功能扫描电脑插件显示的二维码，并在手机上确认服务器地址与电脑身份。</p>
<p>仅打开本页面不会绑定任何设备。8 位验证码只显示在手机应用中，请由你在电脑插件界面手动输入并确认绑定。</p>
</main>
</body>
</html>
`
async function body(req: IncomingMessage): Promise<unknown> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new ApiError('INVALID_MESSAGE', 415)
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > 16384) throw new ApiError('FRAME_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  try { return parseWireJson(Buffer.concat(chunks)) } catch { throw new ApiError('INVALID_MESSAGE') }
}
/**
 * Normalize one bare IPv4/IPv6 literal to a single canonical form. IPv4-mapped
 * IPv6 addresses (e.g. ::ffff:127.0.0.1) collapse to plain IPv4, so a peer
 * observed through a dual-stack socket and a config entry compare equal.
 * Returns null for anything that is not a single IP literal: hostnames, ports,
 * CIDR ranges, comma-separated lists, bracketed hosts and zone identifiers.
 */
export function normalizeIp(value: string): string | null {
  const family = isIP(value)
  if (family === 4) return value.toLowerCase()
  if (family !== 6) return null
  let canonical: string
  try {
    canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1)
  } catch { return null }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (!mapped) return canonical
  const high = Number.parseInt(mapped[1]!, 16), low = Number.parseInt(mapped[2]!, 16)
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`
}
/** Validate and normalize the trusted proxy list at startup. Empty means disabled. */
export function normalizeTrustedProxyIps(values: readonly string[] = []): ReadonlySet<string> {
  const result = new Set<string>()
  for (const raw of values) {
    const value = raw.trim()
    const normalized = value === '' ? null : normalizeIp(value)
    if (normalized === null) throw new Error(`Invalid DSH_SERVER_TRUSTED_PROXY_IPS entry "${raw}": expected a bare IPv4/IPv6 address (no port, CIDR or hostname).`)
    result.add(normalized)
  }
  return result
}
function readSingleForwardedFor(req: IncomingMessage): string {
  let value: string | undefined
  let count = 0
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() !== 'x-forwarded-for') continue
    count++
    value = raw[i + 1]
  }
  if (count !== 1) throw new ApiError('INVALID_MESSAGE')
  return value!
}
/**
 * Resolve the address used for rate limiting. X-Forwarded-For is honored only
 * when the socket peer is a configured trusted proxy; that peer must send one
 * header holding exactly one IP literal, otherwise the request is rejected.
 */
export function clientAddress(req: IncomingMessage, trustedProxyIps: ReadonlySet<string>): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? '')
  if (peer === null) throw new ApiError('INVALID_MESSAGE')
  if (!trustedProxyIps.has(peer)) return peer
  const forwarded = normalizeIp(readSingleForwardedFor(req))
  if (forwarded === null) throw new ApiError('INVALID_MESSAGE')
  return forwarded
}
export function createRemoteServer(config: Config) {
  if (!config.account.trim() || config.password.length < 12) throw new Error('DSH_SERVER_ACCOUNT and DSH_SERVER_PASSWORD (at least 12 characters) are required.')
  const url = new URL(config.publicUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('DSH_SERVER_PUBLIC_URL must be an HTTP(S) origin.')
  const trustedProxyIps = normalizeTrustedProxyIps(config.trustedProxyIps)
  const ice = config.ice ?? parseIceConfig({})
  const attentionWebhookUrl = parseAttentionWebhookUrl(config.attentionWebhookUrl)
  const store = new Store(config.dataFile, config.account.trim(), config.password, {
    ...(config.pairingSecret ? { pairingSecret: config.pairingSecret } : {}),
  })
  const assets = readAssets(config.publicDir ?? publicDir)
  const sessions = new Map<string, number>()
  const limits = new Map<string, { count: number; until: number }>()
  function rate(key: string, max: number) {
    for (const [k, v] of limits) if (v.until < Date.now()) limits.delete(k)
    let entry = limits.get(key)
    if (!entry) { if (limits.size >= 4096) throw new ApiError('RATE_LIMITED', 429); entry = { count: 0, until: Date.now() + 60_000 }; limits.set(key, entry) }
    if (++entry.count > max) throw new ApiError('RATE_LIMITED', 429)
  }
  function token(req: IncomingMessage): string {
    const authorization = req.headers.authorization
    if (authorization) return authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    return /(?:^|;\s*)dsh_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? ''
  }
  function hasAccountSession(req: IncomingMessage): boolean {
    const key = hash(token(req))
    const expires = sessions.get(key)
    if (expires !== undefined) {
      if (expires > Date.now()) return true
      sessions.delete(key)
    }
    return store.hasValidWebSession(key)
  }
  function accountAuth(req: IncomingMessage) {
    if (!hasAccountSession(req)) throw new ApiError('ACCOUNT_AUTH_REQUIRED', 401)
  }
  function deviceAuth(req: IncomingMessage) {
    if (!req.headers.authorization?.startsWith('Bearer ')) throw new ApiError('AUTH_REQUIRED', 401)
    return store.authenticate(req.headers.authorization.slice(7))
  }
  /**
   * Dual-identity management auth for `/api/v1/host/manage/*`:
   * - a valid web login session (Cookie, or session token in Authorization);
   * - a standard account-password desktop Host access token (`Bearer`):
   *   `accountKind === 'standard'`, `role === 'host'`, not pairing-restricted
   *   and not `inboundOnly`.
   * Any invalid/expired/revoked/missing device credential collapses to 401
   * `UNAUTHORIZED`; non-Host or paired/restricted devices are denied 403
   * `WEB_ACCESS_DENIED` (fail-closed).
   */
  function hostManageAuth(req: IncomingMessage): { kind: 'session' } | { kind: 'host'; device: ReturnType<Store['authenticate']> } {
    if (hasAccountSession(req)) return { kind: 'session' }
    const authorization = req.headers.authorization
    if (!authorization?.startsWith('Bearer ')) throw new ApiError('UNAUTHORIZED', 401)
    let device: ReturnType<Store['authenticate']>
    try {
      device = store.authenticate(authorization.slice(7))
    } catch {
      throw new ApiError('UNAUTHORIZED', 401)
    }
    if (
      device.accountKind !== 'standard'
      || device.descriptor.role !== 'host'
      || device.pairingRestricted === true
      || device.inboundOnly === true
    ) {
      throw new ApiError('WEB_ACCESS_DENIED', 403)
    }
    return { kind: 'host', device }
  }
  function cookie(value: string, age: number): string { return `dsh_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}` }
  const profile = () => ({ account: store.account, profile: { displayName: store.account }, isAdmin: false })
  let tunnel: ReverseTunnelGateway | undefined
  let openTunnel: OpenTunnelGate | undefined
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    if (openTunnel?.handlesHost(req.headers.host)) {
      openTunnel.handleHttp(req, res)
      return
    }
    if (tunnel?.handlesHost(req.headers.host)) {
      tunnel.handleHttp(req, res)
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    void route(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return
      const e = error instanceof ApiError ? error : error instanceof z.ZodError ? new ApiError('INVALID_MESSAGE') : new ApiError('INTERNAL_ERROR', 500)
      if (e.status === 429) res.setHeader('Retry-After', '60')
      json(res, e.status, { error: { code: e.code, message: e.code, requestId: randomUUID(), retryable: e.status === 429 || e.status >= 500 } })
    })
  })
  const logger = new Logger('server', config.logLevel ?? 'info')
  store.onPersistError = error => logger.error('store_save_failed', redactPersistError(error))
  const attentionWebhook = attentionWebhookUrl
    ? new AttentionWebhookDispatcher(attentionWebhookUrl, {
        ...config.attentionWebhookOptions,
        logger: logger.child('attention-webhook'),
      })
    : undefined
  // Normalize at this boundary as well: a programmatic caller may pass NaN,
  // Infinity or a negative value straight through the Config object.
  const timing = normalizeGatewayOptions({
    helloTimeoutMs: config.helloTimeoutMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    heartbeatDisconnectMs: config.heartbeatDisconnectMs,
    forceTerminateGraceMs: config.forceTerminateGraceMs,
  })
  const p2p = config.p2p?.enabled === true
    ? new P2pSignaling(ice.stunUrls, config.p2p.history ?? fileP2pHistory(config.dataFile), req => clientAddress(req, trustedProxyIps))
    : undefined
  if (config.tunnel) {
    tunnel = new ReverseTunnelGateway(config.tunnel, {
      publicUrl: url.origin,
      defaultBindHost: '127.0.0.1',
      logger: logger.child('tunnel'),
      heartbeatIntervalMs: timing.heartbeatIntervalMs,
      heartbeatDisconnectMs: timing.heartbeatDisconnectMs,
      resolveClientAddress: req => clientAddress(req, trustedProxyIps),
    })
  }
  if (config.opentunnel) {
    openTunnel = new OpenTunnelGate(config.opentunnel, {
      publicUrl: url.origin,
      ...(config.tunnel?.opencodeHost ? { opencodeHost: config.tunnel.opencodeHost } : {}),
      store,
      logger: logger.child('open-tunnel'),
      resolveClientAddress: req => clientAddress(req, trustedProxyIps),
    })
  }
  const gateway = new Gateway(server, store, url.origin, {
    p2p,
    tunnel,
    openTunnel: openTunnel
      ? {
          handlesHost: hostHeader => openTunnel!.handlesHost(hostHeader),
          handleUpgrade: (req, socket, head) => openTunnel!.handleUpgrade(req, socket, head),
        }
      : undefined,
    ...timing,
    webrtcFallbackTimeoutMs: config.webrtcFallbackTimeoutMs,
    maxFramesPerSec: normalizeMaxFramesPerSec(config.maxFramesPerSec),
    logLevel: config.logLevel,
    logger: logger.child('gateway'),
    turnEnabled: ice.turnUrls.length > 0,
    onAttentionSignal: attentionWebhook
      ? (hostId, hostName, digest) => attentionWebhook.notify(hostId, hostName, digest)
      : undefined,
    onAttentionClear: attentionWebhook
      ? hostId => attentionWebhook.cancel(hostId)
      : undefined,
  })
  function descriptor(d: ReturnType<Store['get']>) {
    const attentionDigest = gateway.attentionDigest(d.descriptor.deviceId)
    return {
      ...d.descriptor,
      membershipId: `account:${hash(store.account).slice(0, 16)}`,
      online: gateway.peers.has(d.descriptor.deviceId),
      lastSeenAt: d.lastSeenAt,
      ...(attentionDigest !== undefined ? { attentionDigest } : {}),
    }
  }
  /** Shared management handlers used by `/account/*` (web) and `/host/manage/*` (web or standard desktop Host). */
  function sendAccountDevices(res: ServerResponse): void {
    json(res, 200, { items: store.list().map(descriptor), serverUrl: url.origin, transport: 'webrtc' })
  }
  async function sendAccountTunnels(res: ServerResponse): Promise<void> {
    json(res, 200, { items: tunnel ? tunnel.status() : disabledTunnelStatus() })
  }
  async function sendOpenTunnelStatus(res: ServerResponse): Promise<void> {
    json(res, 200, openTunnel ? await openTunnel.status() : disabledOpenTunnelStatus())
  }
  async function updateOpenTunnelRegistration(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!openTunnel) throw new ApiError('OPENTUNNEL_DISABLED', 503)
    const payload = openTunnelRegistrationSchema.parse(await body(req))
    json(res, 200, { registration: openTunnel.setRegistration(payload) })
  }
  async function updateOpenTunnelTunnelDisabled(req: IncomingMessage, res: ServerResponse, targetId: string, disabled: boolean): Promise<void> {
    if (!openTunnel) throw new ApiError('OPENTUNNEL_DISABLED', 503)
    if (!OPEN_TUNNEL_ID_PATTERN.test(targetId)) throw new ApiError('INVALID_MESSAGE')
    json(res, 200, await openTunnel.setTunnelDisabled(targetId, disabled))
  }
  async function renameOpenTunnelTunnel(req: IncomingMessage, res: ServerResponse, targetId: string): Promise<void> {
    if (!openTunnel) throw new ApiError('OPENTUNNEL_DISABLED', 503)
    if (!OPEN_TUNNEL_ID_PATTERN.test(targetId)) throw new ApiError('INVALID_MESSAGE')
    if (store.isOpenTunnelRevoked(targetId)) throw new ApiError('DEVICE_REVOKED', 403)
    const { name } = z.object({ name: z.string().trim().min(1).max(80) }).strict().parse(await body(req))
    await store.setOpenTunnelName(targetId, name)
    json(res, 200, { id: targetId, name })
  }
  async function revokeOpenTunnelTunnel(req: IncomingMessage, res: ServerResponse, targetId: string): Promise<void> {
    if (!openTunnel) throw new ApiError('OPENTUNNEL_DISABLED', 503)
    if (!OPEN_TUNNEL_ID_PATTERN.test(targetId)) throw new ApiError('INVALID_MESSAGE')
    await openTunnel.revokeTunnel(targetId)
    json(res, 200, { status: 'revoked', id: targetId })
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    const requestUrl = new URL(req.url ?? '/', url)
    const path = requestUrl.pathname
    const method = req.method
    if (req.headers.origin && req.headers.origin !== url.origin) throw new ApiError('AUTH_INVALID', 403)
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new ApiError('AUTH_INVALID', 403)
    if (method === 'GET' && path === '/pair') {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(PAIR_GUIDE_HTML); return
    }
    const readable = method === 'GET' || method === 'HEAD'
    const staticAsset = path.startsWith('/assets/') || STATIC_ROOT_ASSET_PATHS.has(path)
    // SPA fallback: any GET/HEAD that is not API / WebSocket / health-check returns index.html.
    // Without this, refreshing a client route such as /app/remote hits the unknown-method branch and yields METHOD_NOT_FOUND.
    const spaRoute = readable && !staticAsset && !path.startsWith('/api/') && !path.startsWith('/ws/') && !['/health', '/healthz', '/ready'].includes(path)
    if (readable && (spaRoute || staticAsset)) {
      const name = staticAsset ? path.slice(1) : 'index.html'
      const asset = assets.get(name)
      if (!asset) throw new ApiError('METHOD_NOT_FOUND', 404)
      serveStaticAsset(req, res, asset, name)
      return
    }
    if (method === 'GET' && (path === '/health' || path === '/healthz' || path === '/ready')) { json(res, 200, { status: 'ok' }); return }
    const client = clientAddress(req, trustedProxyIps)
    rate(`api:${client}`, 240)
    if (method === 'GET' && path === '/api/v1/auth/oauth/providers') {
      res.setHeader('Cache-Control', 'no-store')
      json(res, 200, {
        items: [],
        capabilities: { devicePairing: 'dsh-pairing-v1', devicePairingQr: 'fragment-ticket-v1' },
      }); return
    }
    if (method === 'POST' && path === '/api/v1/device-pairing/sessions') {
      rate(`pairing-create:${client}`, PAIRING_CREATE_RATE_LIMIT)
      pairingProofHeader(req, false)
      const { value } = await pairingBody(req)
      const payload = pairingParse(pairingCreateRequestSchema, value)
      const host = normalizePairingDevice(payload.device)
      const created = await store.createPairingSession(host, payload.deepseekUserId)
      json(res, 200, created); return
    }
    if (method === 'POST' && path === '/api/v1/device-pairing/resolve') {
      rate(`pairing-resolve:${client}`, PAIRING_RESOLVE_RATE_LIMIT)
      pairingProofHeader(req, false)
      const { value } = await pairingBody(req)
      const payload = pairingParse(pairingResolveRequestSchema, value)
      json(res, 200, await store.resolvePairingSession(payload.ticket)); return
    }
    const pairingActionMatch = /^\/api\/v1\/device-pairing\/sessions\/([^/]+)\/(claim|host\/status|mobile\/status|host\/confirm|host\/cancel|mobile\/cancel)$/.exec(path)
    if (method === 'POST' && pairingActionMatch) {
      rate(`pairing-request:${client}`, PAIRING_REQUEST_RATE_LIMIT)
      const sessionId = pairingActionMatch[1]!
      const action = pairingActionMatch[2]!
      const exactPath = path
      // Validate the proof header shape/duplication before touching the body or
      // session state so unclaimed mobile requests fail uniformly (no oracle).
      const proof = pairingProofHeader(req, true)!
      const { value, rootText } = await pairingBody(req)
      if (action === 'claim') {
        const payload = pairingParse(pairingClaimRequestSchema, value)
        const device = normalizePairingDevice(payload.device)
        json(res, 200, await store.claimPairingSession({
          sessionId, exactPath, rootText, proof,
          scanSecret: payload.scanSecret,
          device,
          ...(payload.deepseekUserId === undefined ? {} : { deepseekUserId: payload.deepseekUserId }),
        })); return
      }
      if (action === 'host/confirm') {
        const payload = pairingParse(pairingConfirmRequestSchema, value)
        json(res, 200, await store.confirmPairingSession({
          sessionId, exactPath, rootText, proof,
          submissionId: payload.submissionId,
          verificationCode: payload.verificationCode,
        })); return
      }
      pairingParse(pairingEmptyRequestSchema, value)
      const side = action.startsWith('host') ? 'host' as const : 'mobile' as const
      if (action.endsWith('/status')) {
        json(res, 200, await store.getPairingStatus({ sessionId, side, exactPath, rootText, proof })); return
      }
      json(res, 200, await store.cancelPairingSession({ sessionId, side, exactPath, rootText, proof })); return
    }
    if (method === 'GET' && path === '/api/v1/device-memberships') {
      const source = deviceAuth(req)
      const limitValues = requestUrl.searchParams.getAll('limit')
      const cursorValues = requestUrl.searchParams.getAll('cursor')
      if (limitValues.length > 1 || cursorValues.length > 1) throw new ApiError('INVALID_MESSAGE', 422)
      let limit = 50
      if (limitValues.length === 1) {
        const raw = limitValues[0]!
        if (!/^[1-9][0-9]{0,2}$/u.test(raw)) throw new ApiError('INVALID_MESSAGE', 422)
        limit = Number(raw)
        if (limit < 1 || limit > 100) throw new ApiError('INVALID_MESSAGE', 422)
      }
      let cursor: string | undefined
      if (cursorValues.length === 1) {
        const raw = cursorValues[0]!
        if (raw.length === 0 || raw.length > 128) throw new ApiError('INVALID_MESSAGE', 422)
        cursor = raw
      }
      json(res, 200, store.listDeviceMemberships(source.descriptor.deviceId, limit, cursor)); return
    }
    const membershipMatch = /^\/api\/v1\/device-memberships\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && membershipMatch) {
      const source = deviceAuth(req)
      const peerId = membershipMatch[1]!
      if (peerId.length > 128) throw new ApiError('INVALID_MESSAGE', 422)
      const revoked = await store.revokeDeviceMembership(source.descriptor.deviceId, peerId)
      // Persistence is authoritative; a failed in-process notification can only
      // leave stale links that the next authorization check still rejects.
      try {
        gateway.disconnectPair(revoked.hostDeviceId, revoked.clientDeviceId, 'MEMBERSHIP_REQUIRED')
      } catch {
        // Best-effort convergence; the durable revoke already succeeded.
      }
      json(res, 200, { status: 'revoked' }); return
    }
    if (method === 'POST' && path === '/api/v1/auth/login') {
      rate(`login:${client}`, 20)
      const credentials = loginSchema.parse(await body(req))
      if (!equal(credentials.email.trim(), store.account) || !equal(credentials.password, config.password)) throw new ApiError('AUTH_INVALID', 401)
      const rememberDevice = credentials.rememberDevice === true
      const now = Date.now()
      for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key)
      if (sessions.size + store.activeWebSessionCount(now) >= MAX_ACCOUNT_SESSIONS) throw new ApiError('RATE_LIMITED', 429)
      const value = secret(), ttl = rememberDevice ? REMEMBER_DEVICE_TTL_MS : SESSION_TTL_MS
      const expiresAt = now + ttl, key = hash(value)
      if (rememberDevice) await store.createWebSession(key, expiresAt)
      else sessions.set(key, expiresAt)
      res.setHeader('Set-Cookie', cookie(value, Math.floor(ttl / 1000)))
      json(res, 200, { ...profile(), token: value, expiresAt }); return
    }
    if (method === 'GET' && path === '/api/v1/auth/me') { accountAuth(req); json(res, 200, profile()); return }
    if (method === 'POST' && path === '/api/v1/auth/logout') {
      // Session-only endpoint: never treat a device Bearer as an account session.
      if (req.headers.authorization !== undefined && !hasAccountSession(req)) throw new ApiError('ACCOUNT_AUTH_REQUIRED', 401)
      const key = hash(token(req))
      sessions.delete(key)
      await store.deleteWebSession(key)
      res.setHeader('Set-Cookie', cookie('', 0)); json(res, 200, { status: 'ok' }); return
    }
    if (method === 'GET' && path === '/api/v1/account/devices') {
      accountAuth(req); sendAccountDevices(res); return
    }
    if (method === 'GET' && path === '/api/v1/account/tunnels') {
      accountAuth(req); await sendAccountTunnels(res); return
    }
    if (method === 'GET' && path === '/api/v1/account/opentunnel') {
      accountAuth(req); await sendOpenTunnelStatus(res); return
    }
    if (method === 'POST' && path === '/api/v1/account/opentunnel/registration') {
      accountAuth(req); await updateOpenTunnelRegistration(req, res); return
    }
    const openTunnelTunnelMatch = new RegExp(`^/api/v1/account/opentunnel/tunnels/([^/]+)/(disable|enable)$`).exec(path)
    if (method === 'POST' && openTunnelTunnelMatch) {
      accountAuth(req)
      await updateOpenTunnelTunnelDisabled(req, res, openTunnelTunnelMatch[1]!, openTunnelTunnelMatch[2] === 'disable'); return
    }
    const openTunnelRenameMatch = new RegExp(`^/api/v1/account/opentunnel/tunnels/([^/]+)/name$`).exec(path)
    if (method === 'POST' && openTunnelRenameMatch) {
      accountAuth(req); await renameOpenTunnelTunnel(req, res, openTunnelRenameMatch[1]!); return
    }
    const openTunnelRevokeMatch = new RegExp(`^/api/v1/account/opentunnel/tunnels/([^/]+)$`).exec(path)
    if (method === 'DELETE' && openTunnelRevokeMatch) {
      accountAuth(req); await revokeOpenTunnelTunnel(req, res, openTunnelRevokeMatch[1]!); return
    }
    const accountDeviceMatch = /^\/api\/v1\/account\/devices\/([^/]+)$/.exec(path)
    if (method === 'PATCH' && accountDeviceMatch) {
      const targetId = accountDeviceMatch[1]!
      const authorizePatch = () => {
        if (!hasAccountSession(req)) {
          const source = deviceAuth(req)
          if (source.descriptor.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
          if (source.pairingRestricted === true || source.accountKind === 'device_only' || source.inboundOnly === true) {
            throw new ApiError('WEB_ACCESS_DENIED', 403)
          }
        }
        if (store.get(targetId).descriptor.role !== 'host') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      }
      authorizePatch()
      const { name } = z.object({ name: z.string().trim().min(1)
        .refine(value => Buffer.byteLength(value) <= MAX_DEVICE_NAME_LENGTH) }).parse(await body(req))
      await store.rename(targetId, name, { authorize: authorizePatch })
      json(res, 200, { name }); return
    }
    if (method === 'DELETE' && accountDeviceMatch) {
      accountAuth(req)
      await store.revoke(accountDeviceMatch[1]!, { authorize: () => accountAuth(req) })
      json(res, 200, { status: 'revoked' }); return
    }
    // Dedicated desktop-Host management surface. `/api/v1/account/*` keeps its
    // historical device-bearer rejection semantics; both surfaces share the
    // same underlying handlers above.
    if (method === 'GET' && path === '/api/v1/host/manage/devices') {
      hostManageAuth(req); sendAccountDevices(res); return
    }
    const hostManageDeviceMatch = /^\/api\/v1\/host\/manage\/devices\/([^/]+)$/.exec(path)
    if (method === 'PATCH' && hostManageDeviceMatch) {
      const targetId = hostManageDeviceMatch[1]!
      hostManageAuth(req)
      const { name } = hostManageDeviceRenameSchema.parse(await body(req))
      await store.rename(targetId, name, { authorize: () => hostManageAuth(req) })
      json(res, 200, { name }); return
    }
    if (method === 'DELETE' && hostManageDeviceMatch) {
      const targetId = hostManageDeviceMatch[1]!
      hostManageAuth(req)
      await store.revoke(targetId, { authorize: () => hostManageAuth(req) })
      json(res, 200, { status: 'revoked' }); return
    }
    if (method === 'GET' && path === '/api/v1/host/manage/tunnels') {
      hostManageAuth(req); await sendAccountTunnels(res); return
    }
    if (method === 'GET' && path === '/api/v1/host/manage/opentunnel') {
      hostManageAuth(req); await sendOpenTunnelStatus(res); return
    }
    if (method === 'POST' && path === '/api/v1/host/manage/opentunnel/registration') {
      hostManageAuth(req); await updateOpenTunnelRegistration(req, res); return
    }
    const hostManageOpenTunnelTunnelMatch = new RegExp(`^/api/v1/host/manage/opentunnel/tunnels/([^/]+)/(disable|enable)$`).exec(path)
    if (method === 'POST' && hostManageOpenTunnelTunnelMatch) {
      hostManageAuth(req)
      await updateOpenTunnelTunnelDisabled(req, res, hostManageOpenTunnelTunnelMatch[1]!, hostManageOpenTunnelTunnelMatch[2] === 'disable'); return
    }
    const hostManageOpenTunnelRenameMatch = new RegExp(`^/api/v1/host/manage/opentunnel/tunnels/([^/]+)/name$`).exec(path)
    if (method === 'POST' && hostManageOpenTunnelRenameMatch) {
      hostManageAuth(req); await renameOpenTunnelTunnel(req, res, hostManageOpenTunnelRenameMatch[1]!); return
    }
    const hostManageOpenTunnelRevokeMatch = new RegExp(`^/api/v1/host/manage/opentunnel/tunnels/([^/]+)$`).exec(path)
    if (method === 'DELETE' && hostManageOpenTunnelRevokeMatch) {
      hostManageAuth(req); await revokeOpenTunnelTunnel(req, res, hostManageOpenTunnelRevokeMatch[1]!); return
    }
    if (method === 'POST' && (path === '/api/v1/devices/register' || path === '/api/v1/devices/register-owned-role')) {
      const isOwnedRole = path === '/api/v1/devices/register-owned-role'
      if (isOwnedRole) deviceAuth(req)
      else accountAuth(req)
      const { device } = (isOwnedRole ? registerOwnedRoleRequestSchema : deviceRegistrationRequestSchema).parse(await body(req))
      const authorizeRegister = () => {
        if (isOwnedRole) {
          const source = deviceAuth(req)
          if (source.pairingRestricted === true || source.accountKind === 'device_only' || source.inboundOnly === true) {
            throw new ApiError('PAIRING_REQUIRED', 403)
          }
          if (source.descriptor.deviceId === device.deviceId || source.descriptor.role === device.role || source.descriptor.identityKey === device.identityKey) {
            throw new ApiError('INVALID_MESSAGE', 409)
          }
        } else {
          accountAuth(req)
        }
      }
      authorizeRegister()
      json(res, 200, await store.register(device, { allowExisting: !isOwnedRole, authorize: authorizeRegister })); return
    }
    if (method === 'POST' && path === '/api/v1/auth/refresh') {
      const data = deviceRefreshRequestSchema.parse(await body(req))
      json(res, 200, await store.refresh(data.deviceId, data.refreshToken)); return
    }
    if (method === 'DELETE' && path === '/api/v1/devices/self') {
      const selfId = deviceAuth(req).descriptor.deviceId
      await store.revoke(selfId, {
        authorize: () => {
          if (deviceAuth(req).descriptor.deviceId !== selfId) throw new ApiError('AUTH_INVALID', 401)
        },
      })
      json(res, 200, { status: 'revoked' }); return
    }
    if (method === 'GET' && path === '/api/v1/me') { json(res, 200, descriptor(deviceAuth(req))); return }
    if (method === 'GET' && path === '/api/v1/turn/credentials') {
      const source = deviceAuth(req)
      const connectionId = requestUrl.searchParams.get('connection_id') ?? ''
      if (!connectionId || connectionId.length > 128) throw new ApiError('INVALID_MESSAGE')
      if (!gateway.authorizeIce(source.descriptor.deviceId, connectionId)) throw new ApiError('CONNECTION_NOT_FOUND', 404)
      json(res, 200, { iceServers: buildIceServers(ice, source.descriptor.deviceId) }); return
    }
    if (method === 'GET' && path === '/api/v1/devices') {
      const source = deviceAuth(req)
      if (source.descriptor.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const items = store.list().filter(d =>
        d.descriptor.role === 'host'
        && store.hasActiveRelation(source.descriptor.deviceId, d.descriptor.deviceId)).map(d => {
        const { identityKey: _key, ...item } = descriptor(d)
        return item
      })
      json(res, 200, { items, nextCursor: null }); return
    }
    const renameMatch = /^\/api\/v1\/devices\/([^/]+)\/name$/.exec(path)
    if (method === 'POST' && renameMatch) {
      accountAuth(req)
      const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(await body(req))
      const updated = await store.rename(renameMatch[1]!, name, { authorize: () => accountAuth(req) })
      json(res, 200, descriptor(updated)); return
    }
    const match = /^\/api\/v1\/devices\/([^/]+)(\/presence)?$/.exec(path)
    if (method === 'GET' && match) {
      const source = deviceAuth(req), target = store.get(match[1]!)
      if (source.descriptor.role === target.descriptor.role) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      if (!store.hasActiveRelation(source.descriptor.deviceId, target.descriptor.deviceId)) {
        throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      }
      const d = descriptor(target)
      json(res, 200, match[2]
        ? {
            deviceId: d.deviceId,
            online: d.online,
            lastSeenAt: d.lastSeenAt,
            ...(d.attentionDigest !== undefined ? { attentionDigest: d.attentionDigest } : {}),
          }
        : d); return
    }
    throw new ApiError('METHOD_NOT_FOUND', 404)
  }
  return {
    server, store, gateway, logger, ...(tunnel ? { tunnel } : {}), ...(openTunnel ? { openTunnel } : {}),
    close: async () => {
      attentionWebhook?.close()
      gateway.close()
      const tunnelClosed = tunnel?.close()
      const openTunnelClosed = openTunnel?.close()
      const p2pClosed = p2p?.close()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await Promise.all([store.flush(), p2pClosed, tunnelClosed, openTunnelClosed])
      store.close()
    },
  }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value))
}
