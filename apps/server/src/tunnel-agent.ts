import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { hostname } from 'node:os'
import { WebSocket } from 'ws'
import {
  forwardHttpRequestHeaders,
  forwardResponseHeaders,
  forwardWebSocketRequestHeaders,
  MAX_HTTP_BODY_BYTES,
  MAX_TUNNEL_BUFFERED_BYTES,
  MAX_TUNNEL_FRAME_BYTES,
  MAX_WS_MESSAGE_BYTES,
  normalizeWireCloseCode,
  rawDataToBuffer,
  sanitizeAgentName,
  truncateCloseReason,
  TUNNEL_WS_PATH,
  validateForwardPath,
} from './tunnel.js'

const DEFAULT_SERVICE = 'opencode'
const DEFAULT_TARGET = 'http://127.0.0.1:4096'
const DEFAULT_RETRY_BASE_MS = 1000
const DEFAULT_RETRY_MAX_MS = 30_000
const MAX_HTTP_AGENT_CHUNK_BYTES = 256 * 1024
const MAX_QUEUED_WS_FRAMES = 64

export type TunnelAgentState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'auth_failed' | 'replaced' | 'stopped'

export interface TunnelAgentStatusDetail {
  code?: number
  retryInMs?: number
  service?: string
  name?: string
}

export interface TunnelAgentStopResult {
  reason: 'stopped' | 'auth_failed' | 'replaced'
  code?: number
}

export interface TunnelAgentOptions {
  serverUrl: string
  secret: string
  service?: string
  target?: string
  name?: string
  retryBaseMs?: number
  retryMaxMs?: number
  onStatus?: (state: TunnelAgentState, detail?: TunnelAgentStatusDetail) => void
}

export interface LoopbackTarget {
  port: number
  connectHost: string
  display: string
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function normalizeTunnelServerUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Invalid tunnel server URL.')
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new Error('Tunnel server URL must use http://, https://, ws:// or wss://.')
  }
  url.username = ''
  url.password = ''
  const secure = url.protocol === 'https:' || url.protocol === 'wss:'
  url.protocol = secure ? 'wss:' : 'ws:'
  url.pathname = TUNNEL_WS_PATH
  url.search = ''
  url.hash = ''
  return url.toString()
}

/**
 * Strict loopback-only target validation. A remote URL would turn the agent
 * into an SSRF pivot into the user's LAN, so anything non-loopback is rejected
 * before any connection is attempted.
 */
export function parseLoopbackTarget(raw: string): LoopbackTarget {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Invalid tunnel target URL.')
  }
  if (url.protocol !== 'http:') {
    throw new Error('Tunnel target must use http:// and a loopback host (127.0.0.1, localhost or [::1]).')
  }
  if (url.username || url.password) {
    throw new Error('Tunnel target URL must not include credentials.')
  }
  const host = url.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('Tunnel target must point to a loopback host (127.0.0.1, localhost or [::1]); non-loopback targets are rejected.')
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Tunnel target must be a loopback origin without path, query or fragment.')
  }
  const port = url.port === '' ? 80 : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid tunnel target port.')
  }
  const connectHost = host === '[::1]' ? '::1' : '127.0.0.1'
  return { port, connectHost, display: `http://${host}:${port}` }
}

interface AgentHttpStream {
  kind: 'http'
  streamId: string
  req: ClientRequest
  res?: IncomingMessage
  bytes: number
  cleaned: boolean
}

interface AgentWsStream {
  kind: 'ws'
  streamId: string
  ws: WebSocket
  opened: boolean
  cleaned: boolean
  queued: Array<{ binary: boolean; data: Buffer }>
}

type AgentStream = AgentHttpStream | AgentWsStream

function normalizeHeaderRecord(value: unknown): Record<string, string | string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const result: Record<string, string | string[]> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') result[key.toLowerCase()] = item
    else if (Array.isArray(item) && item.every(entry => typeof entry === 'string')) {
      result[key.toLowerCase()] = [...item] as string[]
    }
  }
  return result
}

function wireHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

export class TunnelAgent {
  readonly serverUrl: string
  readonly service: string
  readonly target: LoopbackTarget
  readonly name: string
  state: TunnelAgentState = 'idle'
  private readonly secret: string
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly onStatus?: (state: TunnelAgentState, detail?: TunnelAgentStatusDetail) => void
  private ws?: WebSocket
  private retryTimer?: NodeJS.Timeout
  private retryDelayMs: number
  private closing = false
  private stopPromise?: Promise<void>
  private stopResult?: TunnelAgentStopResult
  private readonly stopWaiters: Array<(result: TunnelAgentStopResult) => void> = []
  private readonly streams = new Map<string, AgentStream>()

  constructor(options: TunnelAgentOptions) {
    this.serverUrl = normalizeTunnelServerUrl(options.serverUrl)
    if (typeof options.secret !== 'string' || options.secret.length === 0) {
      throw new Error('Tunnel secret is required.')
    }
    this.secret = options.secret
    const service = (options.service ?? DEFAULT_SERVICE).trim()
    if (!service || service.length > 32) throw new Error('Invalid tunnel service name.')
    this.service = service
    this.target = parseLoopbackTarget(options.target ?? DEFAULT_TARGET)
    this.name = sanitizeAgentName(options.name ?? hostname()) ?? 'unknown'
    this.retryBaseMs = Number.isInteger(options.retryBaseMs) && options.retryBaseMs! > 0 ? options.retryBaseMs! : DEFAULT_RETRY_BASE_MS
    this.retryMaxMs = Number.isInteger(options.retryMaxMs) && options.retryMaxMs! > 0
      ? Math.max(options.retryMaxMs!, this.retryBaseMs)
      : Math.max(DEFAULT_RETRY_MAX_MS, this.retryBaseMs)
    this.retryDelayMs = this.retryBaseMs
    this.onStatus = options.onStatus
  }

  start(): void {
    if (this.closing || this.ws) return
    this.closing = false
    this.connect()
  }

  wait(): Promise<TunnelAgentStopResult> {
    if (this.stopResult) return Promise.resolve(this.stopResult)
    return new Promise(resolve => { this.stopWaiters.push(resolve) })
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.closing = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    this.abortLocalStreams()
    const socket = this.ws
    this.ws = undefined
    this.stopPromise = (async () => {
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            try { socket.terminate() } catch { /* already closed */ }
            resolve()
          }, 300)
          timer.unref()
          socket.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
          try {
            if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'agent stopped')
            else socket.terminate()
          } catch {
            clearTimeout(timer)
            try { socket.terminate() } catch { /* already closed */ }
            resolve()
          }
        })
      }
      this.setState('stopped')
      this.resolveStop({ reason: 'stopped' })
    })()
    return this.stopPromise
  }

  private setState(state: TunnelAgentState, detail?: TunnelAgentStatusDetail): void {
    this.state = state
    try { this.onStatus?.(state, detail) } catch { /* observer errors must not break reconnection */ }
  }

  private resolveStop(result: TunnelAgentStopResult): void {
    if (this.stopResult) return
    this.stopResult = result
    for (const resolve of this.stopWaiters.splice(0)) resolve(result)
  }

  private connect(): void {
    if (this.closing) return
    this.setState('connecting')
    const socket = new WebSocket(this.serverUrl, {
      perMessageDeflate: false,
      maxPayload: MAX_TUNNEL_FRAME_BYTES,
      handshakeTimeout: 15_000,
    })
    this.ws = socket
    socket.on('open', () => {
      if (this.closing || this.ws !== socket) {
        try { socket.close(1000, '') } catch { socket.terminate() }
        return
      }
      this.send({
        type: 'tunnel.hello',
        service: this.service,
        secret: this.secret,
        name: this.name,
      })
    })
    socket.on('message', (data, isBinary) => {
      if (this.ws !== socket) return
      this.handleServerFrame(data, isBinary)
    })
    socket.on('close', (code) => {
      if (this.ws !== socket) return
      this.ws = undefined
      this.abortLocalStreams()
      if (this.closing) {
        this.setState('stopped')
        this.resolveStop({ reason: 'stopped' })
        return
      }
      if (code === 4001 || code === 4004) {
        this.setState('auth_failed', { code })
        this.resolveStop({ reason: 'auth_failed', code })
        return
      }
      if (code === 4003) {
        this.setState('replaced', { code })
        this.resolveStop({ reason: 'replaced', code })
        return
      }
      this.scheduleRetry(code)
    })
    socket.on('error', () => {
      // `close` follows and drives the retry/auth-failure state machine.
    })
  }

  private scheduleRetry(code: number): void {
    if (this.closing) return
    const delay = this.retryDelayMs
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.retryMaxMs)
    this.setState('reconnecting', { code, retryInMs: delay })
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.connect()
    }, delay)
  }

  private send(frame: Record<string, unknown>, allowWhenBackpressured = false): boolean {
    const socket = this.ws
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    if (!allowWhenBackpressured && socket.bufferedAmount > MAX_TUNNEL_BUFFERED_BYTES) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  private handleServerFrame(raw: unknown, isBinary: boolean): void {
    if (isBinary) return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawDataToBuffer(raw as never).toString('utf8'))
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const frame = parsed as Record<string, unknown>
    switch (frame.type) {
      case 'tunnel.welcome': {
        this.retryDelayMs = this.retryBaseMs
        this.setState('connected', { service: this.service, name: this.name })
        return
      }
      case 'ping': {
        if (typeof frame.nonce === 'string') this.send({ type: 'pong', nonce: frame.nonce })
        return
      }
      case 'http.open': {
        this.openHttp(frame)
        return
      }
      case 'http.req.chunk': {
        this.handleHttpRequestChunk(frame)
        return
      }
      case 'http.req.end': {
        const stream = this.httpStream(frame.streamId)
        if (stream) {
          try { stream.req.end() } catch { this.destroyHttpStream(stream, true) }
        }
        return
      }
      case 'http.abort': {
        this.abortStream(frame.streamId)
        return
      }
      case 'ws.open': {
        this.openWebSocket(frame)
        return
      }
      case 'ws.frame': {
        this.handleWsFrame(frame)
        return
      }
      case 'ws.close': {
        this.handleWsClose(frame)
        return
      }
      default:
        return
    }
  }

  private httpStream(streamId: unknown): AgentHttpStream | undefined {
    if (typeof streamId !== 'string') return undefined
    const stream = this.streams.get(streamId)
    return stream && stream.kind === 'http' && !stream.cleaned ? stream : undefined
  }

  private openHttp(frame: Record<string, unknown>): void {
    const streamId = typeof frame.streamId === 'string' ? frame.streamId : ''
    if (!streamId) return
    if (this.streams.has(streamId)) return
    const path = validateForwardPath(frame.url)
    if (!path) {
      this.sendHttpError(streamId, 400, 'INVALID_MESSAGE', 'Invalid tunnel request URL')
      return
    }
    const method = typeof frame.method === 'string' && /^[A-Z]{1,16}$/.test(frame.method) ? frame.method : 'GET'
    const headers = forwardHttpRequestHeaders(normalizeHeaderRecord(frame.headers)) as Record<string, string | string[]>
    let upstream: ClientRequest
    try {
      upstream = httpRequest({
        hostname: this.target.connectHost,
        port: this.target.port,
        path,
        method,
        headers,
        agent: false,
        setHost: false,
      })
    } catch {
      this.sendHttpError(streamId, 502, 'TUNNEL_ERROR', 'Could not create local OpenCode request')
      return
    }
    const stream: AgentHttpStream = {
      kind: 'http',
      streamId,
      req: upstream,
      bytes: 0,
      cleaned: false,
    }
    this.streams.set(streamId, stream)
    upstream.on('response', response => {
      if (stream.cleaned) {
        response.destroy()
        return
      }
      stream.res = response
      const status = typeof response.statusCode === 'number' && response.statusCode >= 100 && response.statusCode <= 599
        ? response.statusCode
        : 502
      const headSent = this.send({
        type: 'http.res.head',
        streamId,
        status,
        ...(response.statusMessage ? { statusMessage: response.statusMessage } : {}),
        headers: forwardResponseHeaders(response.headers as Record<string, string | string[] | undefined>),
      }, true)
      if (!headSent) {
        this.destroyHttpStream(stream, true)
        return
      }
      response.on('data', (chunk: Buffer | string) => {
        if (stream.cleaned) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (!this.sendHttpChunks('http.res.chunk', streamId, buffer)) {
          this.destroyHttpStream(stream, true)
        }
      })
      response.on('end', () => {
        if (stream.cleaned) return
        stream.cleaned = true
        this.streams.delete(streamId)
        this.send({ type: 'http.res.end', streamId }, true)
      })
      response.on('aborted', () => { this.destroyHttpStream(stream, true) })
      response.on('error', () => { this.destroyHttpStream(stream, true) })
      response.on('close', () => {
        if (!stream.cleaned && !response.complete) this.destroyHttpStream(stream, true)
      })
    })
    upstream.on('error', () => {
      if (stream.cleaned) return
      if (!stream.res) {
        stream.cleaned = true
        this.streams.delete(streamId)
        this.send({ type: 'http.abort', streamId })
      } else {
        this.destroyHttpStream(stream, true)
      }
    })
  }

  private handleHttpRequestChunk(frame: Record<string, unknown>): void {
    const stream = this.httpStream(frame.streamId)
    if (!stream) return
    if (typeof frame.data !== 'string' || frame.data.length > 2 * 1024 * 1024) {
      this.destroyHttpStream(stream, true)
      return
    }
    const buffer = Buffer.from(frame.data, 'base64')
    stream.bytes += buffer.length
    if (stream.bytes > MAX_HTTP_BODY_BYTES) {
      this.destroyHttpStream(stream, true)
      return
    }
    try {
      stream.req.write(buffer)
    } catch {
      this.destroyHttpStream(stream, true)
    }
  }

  private sendHttpChunks(type: 'http.res.chunk', streamId: string, buffer: Buffer): boolean {
    for (let offset = 0; offset < buffer.length; offset += MAX_HTTP_AGENT_CHUNK_BYTES) {
      const slice = buffer.subarray(offset, Math.min(offset + MAX_HTTP_AGENT_CHUNK_BYTES, buffer.length))
      if (!this.send({ type, streamId, data: slice.toString('base64') })) return false
    }
    return true
  }

  private sendHttpError(streamId: string, status: number, code: string, message: string): void {
    const body = Buffer.from(JSON.stringify({ error: { code, message } }), 'utf8')
    this.send({
      type: 'http.res.head',
      streamId,
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
      },
    })
    this.send({ type: 'http.res.chunk', streamId, data: body.toString('base64') })
    this.send({ type: 'http.res.end', streamId })
  }

  private destroyHttpStream(stream: AgentHttpStream, notifyServer: boolean): void {
    if (stream.cleaned) return
    stream.cleaned = true
    this.streams.delete(stream.streamId)
    try { stream.req.destroy() } catch { /* already closed */ }
    if (stream.res) {
      try { stream.res.destroy() } catch { /* already closed */ }
    }
    if (notifyServer) this.send({ type: 'http.abort', streamId: stream.streamId }, true)
  }

  private abortStream(streamId: unknown): void {
    if (typeof streamId !== 'string') return
    const stream = this.streams.get(streamId)
    if (!stream) return
    if (stream.kind === 'http') this.destroyHttpStream(stream, false)
    else this.destroyWsStream(stream, false)
  }

  private openWebSocket(frame: Record<string, unknown>): void {
    const streamId = typeof frame.streamId === 'string' ? frame.streamId : ''
    if (!streamId) return
    if (this.streams.has(streamId)) return
    const path = validateForwardPath(frame.url)
    if (!path) {
      this.send({ type: 'ws.open.error', streamId, status: 400 })
      return
    }
    const rawHeaders = forwardWebSocketRequestHeaders(normalizeHeaderRecord(frame.headers))
    const rawProtocol = rawHeaders['sec-websocket-protocol']
    delete rawHeaders['sec-websocket-protocol']
    const protocols = (Array.isArray(rawProtocol) ? rawProtocol.join(',') : rawProtocol ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
    const url = `ws://${wireHost(this.target.connectHost)}:${this.target.port}${path}`
    let socket: WebSocket
    try {
      socket = new WebSocket(url, protocols, {
        headers: rawHeaders,
        perMessageDeflate: false,
        maxPayload: MAX_WS_MESSAGE_BYTES,
        handshakeTimeout: 15_000,
      })
    } catch {
      this.send({ type: 'ws.open.error', streamId, status: 400 })
      return
    }
    const stream: AgentWsStream = {
      kind: 'ws',
      streamId,
      ws: socket,
      opened: false,
      cleaned: false,
      queued: [],
    }
    this.streams.set(streamId, stream)
    let upgradeHeaders: Record<string, string | string[]> | undefined
    socket.on('upgrade', response => {
      upgradeHeaders = forwardResponseHeaders(response.headers as Record<string, string | string[] | undefined>)
    })
    socket.on('open', () => {
      if (stream.cleaned) {
        try { socket.close(1000, '') } catch { socket.terminate() }
        return
      }
      stream.opened = true
      this.send({
        type: 'ws.opened',
        streamId,
        ...(socket.protocol ? { protocol: socket.protocol } : {}),
        ...(upgradeHeaders ? { headers: upgradeHeaders } : {}),
      })
      for (const queued of stream.queued.splice(0)) {
        try { socket.send(queued.data, { binary: queued.binary }) } catch { /* close event cleans up */ }
      }
    })
    socket.on('message', (data, isBinary) => {
      if (stream.cleaned) return
      const buffer = rawDataToBuffer(data)
      if (buffer.length > MAX_WS_MESSAGE_BYTES) {
        this.destroyWsStream(stream, true, 1009, 'message too big')
        return
      }
      if (!this.send({ type: 'ws.frame', streamId, binary: isBinary, data: buffer.toString('base64') })) {
        this.destroyWsStream(stream, true, 1011, 'slow consumer')
      }
    })
    socket.on('close', (code, reason) => {
      if (stream.cleaned) return
      stream.cleaned = true
      this.streams.delete(streamId)
      this.send({
        type: 'ws.close',
        streamId,
        code: normalizeWireCloseCode(code),
        reason: truncateCloseReason(reason.toString()),
      }, true)
    })
    socket.on('unexpected-response', (upstreamReq, response) => {
      if (stream.cleaned) {
        response.resume()
        return
      }
      stream.cleaned = true
      this.streams.delete(streamId)
      const status = typeof response.statusCode === 'number' && response.statusCode >= 400 && response.statusCode <= 599
        ? response.statusCode
        : 502
      response.resume()
      try { upstreamReq.destroy() } catch { /* already closed */ }
      this.send({ type: 'ws.open.error', streamId, status })
    })
    socket.on('error', () => {
      if (stream.cleaned) return
      const wasOpened = stream.opened
      stream.cleaned = true
      this.streams.delete(streamId)
      if (!wasOpened) this.send({ type: 'ws.open.error', streamId, status: 502 })
      else this.send({ type: 'ws.close', streamId, code: 1011, reason: '' })
    })
  }

  private handleWsFrame(frame: Record<string, unknown>): void {
    const streamId = typeof frame.streamId === 'string' ? frame.streamId : ''
    const stream = this.streams.get(streamId)
    if (!stream || stream.kind !== 'ws' || stream.cleaned) return
    if (typeof frame.data !== 'string' || frame.data.length > MAX_TUNNEL_FRAME_BYTES) {
      this.destroyWsStream(stream, true, 1009, 'message too big')
      return
    }
    const buffer = Buffer.from(frame.data, 'base64')
    if (buffer.length > MAX_WS_MESSAGE_BYTES) {
      this.destroyWsStream(stream, true, 1009, 'message too big')
      return
    }
    if (!stream.opened || stream.ws.readyState !== WebSocket.OPEN) {
      if (stream.queued.length >= MAX_QUEUED_WS_FRAMES) {
        this.destroyWsStream(stream, true, 1011, 'queue overflow')
        return
      }
      stream.queued.push({ binary: frame.binary === true, data: buffer })
      return
    }
    if (stream.ws.bufferedAmount > MAX_TUNNEL_BUFFERED_BYTES) {
      this.destroyWsStream(stream, true, 1011, 'slow consumer')
      return
    }
    try {
      stream.ws.send(buffer, { binary: frame.binary === true })
    } catch {
      this.destroyWsStream(stream, true, 1011, '')
    }
  }

  private handleWsClose(frame: Record<string, unknown>): void {
    const streamId = typeof frame.streamId === 'string' ? frame.streamId : ''
    const stream = this.streams.get(streamId)
    if (!stream || stream.kind !== 'ws' || stream.cleaned) return
    stream.cleaned = true
    this.streams.delete(streamId)
    const code = normalizeWireCloseCode(frame.code)
    const reason = truncateCloseReason(frame.reason)
    try {
      if (stream.ws.readyState === WebSocket.OPEN) stream.ws.close(code, reason)
      else if (stream.ws.readyState !== WebSocket.CLOSED) stream.ws.terminate()
    } catch {
      try { stream.ws.terminate() } catch { /* already closed */ }
    }
  }

  private destroyWsStream(stream: AgentWsStream, notifyServer: boolean, code = 1011, reason = ''): void {
    if (stream.cleaned) return
    stream.cleaned = true
    this.streams.delete(stream.streamId)
    try {
      if (stream.ws.readyState === WebSocket.OPEN) stream.ws.close(normalizeWireCloseCode(code), truncateCloseReason(reason))
      else if (stream.ws.readyState !== WebSocket.CLOSED) stream.ws.terminate()
    } catch {
      try { stream.ws.terminate() } catch { /* already closed */ }
    }
    if (notifyServer) this.send({ type: 'ws.close', streamId: stream.streamId, code: normalizeWireCloseCode(code), reason: truncateCloseReason(reason) }, true)
  }

  private abortLocalStreams(): void {
    for (const stream of [...this.streams.values()]) {
      if (stream.kind === 'http') this.destroyHttpStream(stream, false)
      else this.destroyWsStream(stream, false)
    }
    this.streams.clear()
  }
}
