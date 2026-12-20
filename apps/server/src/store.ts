import { createHash, createHmac, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { accountDeviceDescriptorSchema, type AccountDeviceDescriptor } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import {
  PAIRING_MAX_ACTIVE_SESSIONS,
  PAIRING_RECOVERY_WINDOW_MS,
  PAIRING_SESSION_TTL_MS,
  PairingVault,
  generateX25519KeyPair,
  pairingStateSchema,
  verifyPairingProof,
  type PairingAccountKind,
  type PairingCreatedResponse,
  type PairingCredentials,
  type PairingDevice,
  type PairingSide,
  type PairingState,
  type PairingStatusResponse,
  type PairingTokenPair,
} from './pairing.js'

const TOKEN_SERIALIZE_CHUNK_SIZE = 512
const TOUCH_DEBOUNCE_MS = 250
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,32}$/

export function redactPersistError(error: unknown): { errorName: string; errorCode?: string } {
  let errorName = 'Error'
  try {
    const name = error instanceof Error ? error.name : undefined
    if (typeof name === 'string' && SAFE_ERROR_NAME.test(name)) errorName = name
  } catch {
    errorName = 'Error'
  }
  let errorCode: string | undefined
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) errorCode = code
  } catch {
    errorCode = undefined
  }
  return errorCode !== undefined ? { errorName, errorCode } : { errorName }
}

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const secret = (): string => randomBytes(32).toString('base64url')
export const equal = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)))
const tokenSchema = z.object({
  kind: z.enum(['access', 'refresh']), deviceId: z.string(), expires: z.number(), used: z.boolean(),
  recovery: z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), accessExpires: z.number().int().positive() }).optional(),
})
const deepseekDigestSchema = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/u), verified: z.literal(false) }).strict()
const savedDeviceSchema = z.object({
  descriptor: accountDeviceDescriptorSchema,
  revoked: z.boolean(),
  lastSeenAt: z.number(),
  // Optional pairing metadata; legacy state.json files are filled with defaults on load.
  ownerId: z.string().min(1).max(254).optional(),
  accountKind: z.enum(['standard', 'device_only']).optional(),
  pairingRestricted: z.boolean().optional(),
  inboundOnly: z.boolean().optional(),
  deepseekUserIdDigest: deepseekDigestSchema.optional(),
})
const pairingDeviceStoredSchema = z.object({
  deviceId: z.string().min(1).max(128),
  name: z.string(),
  role: z.enum(['host', 'client']),
  platform: z.string(),
  identityKey: z.string(),
  clientVersion: z.string().nullable(),
  harnessVersion: z.string().nullable(),
}).strict()
const pairingCredentialsEncSchema = z.object({ host: z.string().min(1), mobile: z.string().min(1) }).strict()
const pairingSessionSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  recoverUntil: z.number().int(),
  state: pairingStateSchema,
  failureReason: z.string().nullable(),
  host: pairingDeviceStoredSchema,
  mobile: pairingDeviceStoredSchema.nullable(),
  serverPublicKey: z.string().min(1),
  serverPrivateKeyEnc: z.string().min(1),
  scanSecretHash: z.string().regex(/^[a-f0-9]{64}$/u),
  verificationCodeEnc: z.string().nullable(),
  attemptConsumed: z.boolean(),
  submissionId: z.string().nullable(),
  submissionHmac: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  submissionResult: z.enum(['approved', 'failed']).nullable(),
  claimHmac: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  hostDeepseekDigest: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  mobileDeepseekDigest: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  credentialsEnc: pairingCredentialsEncSchema.nullable(),
  account: z.string().nullable(),
  accountKind: z.enum(['standard', 'device_only']).nullable(),
  membershipId: z.string().nullable(),
}).strict()
const membershipSchema = z.object({
  membershipId: z.string().min(1),
  hostDeviceId: z.string().min(1),
  clientDeviceId: z.string().min(1),
  authorizedAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
  source: z.enum(['pairing', 'account']),
  pairingSessionId: z.string().nullable(),
}).strict()
const pairingAuditSchema = z.object({
  sessionId: z.string().nullable(),
  event: z.string(),
  deviceId: z.string().nullable(),
  at: z.number().int(),
}).strict()
const webSessionSchema = z.object({ expires: z.number().int() })
const stateSchema = z.object({
  version: z.literal(1), account: z.string(), salt: z.string(), verifier: z.string(),
  devices: z.record(z.string(), savedDeviceSchema), tokens: z.record(z.string(), tokenSchema),
  // Optional so legacy state.json files without persisted browser sessions keep loading.
  webSessions: z.record(z.string(), webSessionSchema).optional(),
  // Optional: admin-disabled public tunnel IDs (id -> disabledAt Unix ms). Legacy files default to {}.
  disabledOpenTunnels: z.record(z.string(), z.number()).optional(),
  // Optional: permanently deleted/revoked OpenTunnel IDs (id -> revokedAt Unix ms). Legacy files default to {}.
  revokedOpenTunnels: z.record(z.string(), z.number()).optional(),
  // Optional: custom display names for OpenTunnel IDs (id -> name). Legacy files default to {}.
  openTunnelNames: z.record(z.string(), z.string()).optional(),
  // Optional pairing state; legacy files default to empty collections.
  pairingSessions: z.record(z.string(), pairingSessionSchema).optional(),
  memberships: z.record(z.string(), membershipSchema).optional(),
  pairingAudit: z.array(pairingAuditSchema).optional(),
})
export type SavedDevice = z.infer<typeof savedDeviceSchema>
type SavedWebSession = z.infer<typeof webSessionSchema>
type SavedToken = z.infer<typeof tokenSchema>
type SavedPairingSession = z.infer<typeof pairingSessionSchema>
type SavedMembership = z.infer<typeof membershipSchema>
type SavedPairingAudit = z.infer<typeof pairingAuditSchema>
type StoreState = Omit<z.infer<typeof stateSchema>, 'webSessions' | 'disabledOpenTunnels' | 'revokedOpenTunnels' | 'openTunnelNames' | 'pairingSessions' | 'memberships' | 'pairingAudit'> & {
  webSessions: Record<string, SavedWebSession>
  disabledOpenTunnels: Record<string, number>
  revokedOpenTunnels: Record<string, number>
  openTunnelNames: Record<string, string>
  pairingSessions: Record<string, SavedPairingSession>
  memberships: Record<string, SavedMembership>
  pairingAudit: SavedPairingAudit[]
}
type SaveSnapshot = {
  devices?: Record<string, SavedDevice>
  tokens?: Record<string, SavedToken>
  webSessions?: Record<string, SavedWebSession>
  disabledOpenTunnels?: Record<string, number>
  revokedOpenTunnels?: Record<string, number>
  openTunnelNames?: Record<string, string>
  pairingSessions?: Record<string, SavedPairingSession>
  memberships?: Record<string, SavedMembership>
  pairingAudit?: SavedPairingAudit[]
}
export const OPEN_TUNNEL_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const MAX_WEB_SESSIONS = 256
const MAX_DEVICES = 256
const PAIRING_AUDIT_RETENTION_MS = 30 * 86400_000
type SaveOptions = { fromTouchTimer?: boolean }
type IssuedTokens = { accessToken: string; refreshToken: string; accessTokenExpiresAt: number; refreshTokenExpiresAt: number }

// Domain-separated HMACs keyed by the presented bearer, NOT its stored digest.
// The nonce alone cannot recover credentials from a copy of state.json.
function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

/** Single-process store. Only token digests and public identities reach disk. */
export class Store {
  private state: StoreState
  private writeQueue: Promise<void> = Promise.resolve()
  private touchTimer: ReturnType<typeof setTimeout> | undefined
  private touchDirty = false
  private readonly pairing: PairingVault
  private cleanupTimer: ReturnType<typeof setInterval> | undefined
  onInvalidate: (id: string) => void = () => {}
  onPersistError: (error: unknown) => void = error => {
    const { errorName, errorCode } = redactPersistError(error)
    console.error('Store background save failed:', errorCode ? `${errorName} (${errorCode})` : errorName)
  }
  constructor(private readonly file: string, readonly account: string, password: string, options?: { pairingSecret?: string }) {
    const previous = existsSync(file) ? stateSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined
    const salt = previous?.salt ?? secret()
    const verifier = scryptSync(password, salt, 32).toString('hex')
    this.state = previous
      ? {
          ...previous,
          devices: previous.devices,
          webSessions: previous.webSessions ?? {},
          disabledOpenTunnels: previous.disabledOpenTunnels ?? {},
          revokedOpenTunnels: previous.revokedOpenTunnels ?? {},
          openTunnelNames: previous.openTunnelNames ?? {},
          pairingSessions: previous.pairingSessions ?? {},
          memberships: previous.memberships ?? {},
          pairingAudit: previous.pairingAudit ?? [],
        }
      : {
          version: 1, account, salt, verifier, devices: {}, tokens: {}, webSessions: {},
          disabledOpenTunnels: {}, revokedOpenTunnels: {}, openTunnelNames: {},
          pairingSessions: {}, memberships: {}, pairingAudit: [],
        }
    // Materialize legacy defaults so every loaded device has explicit ownership/flags.
    for (const [id, device] of Object.entries(this.state.devices)) {
      this.state.devices[id] = {
        ...device,
        ownerId: device.ownerId ?? this.state.account,
        accountKind: device.accountKind ?? 'standard',
        pairingRestricted: device.pairingRestricted ?? false,
        inboundOnly: device.inboundOnly ?? false,
      }
    }
    this.pairing = new PairingVault(file, options?.pairingSecret)
    if (this.state.account !== account) {
      this.state.devices = {}
      this.state.memberships = {}
      this.state.pairingSessions = {}
      this.state.pairingAudit = []
    }
    if (this.state.account !== account || !equal(this.state.verifier, verifier)) {
      this.state.tokens = {}
      this.state.webSessions = {}
      this.state.pairingSessions = {}
    }
    Object.assign(this.state, { account, verifier })
    this.saveSync()
    this.cleanupTimer = setInterval(() => {
      if (Object.keys(this.state.pairingSessions).length === 0 && this.state.pairingAudit.length === 0) return
      this.enqueue(async () => {
        const now = Date.now()
        const cleaned = this.cleanupPairingSessions(this.state.pairingSessions, now)
        const audit = this.prunePairingAudit(this.state.pairingAudit, now)
        const auditChanged = audit.length !== this.state.pairingAudit.length
        if (!cleaned.changed && !auditChanged) return
        await this.save({ pairingSessions: cleaned.sessions, pairingAudit: audit })
        this.state.pairingSessions = cleaned.sessions
        this.state.pairingAudit = audit
      }).catch(error => this.onPersistError(error))
    }, 60_000)
    this.cleanupTimer.unref()
  }
  close(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    if (this.touchTimer) {
      clearTimeout(this.touchTimer)
      this.touchTimer = undefined
    }
  }
  private saveSync(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
  private save(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    return this.saveAsync(snapshot, options)
  }
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }
  private scheduleTouchFlush(): void {
    if (this.touchTimer) return
    this.touchTimer = setTimeout(() => {
      this.touchTimer = undefined
      if (!this.touchDirty) return
      this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save(undefined, { fromTouchTimer: true })
      }).catch(error => {
        this.onPersistError(error)
      })
    }, TOUCH_DEBOUNCE_MS)
    this.touchTimer.unref()
  }
  private async saveAsync(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    const hadPendingTouch = this.touchDirty
    const hadPendingTimer = this.touchTimer !== undefined
    if (this.touchTimer) {
      clearTimeout(this.touchTimer)
      this.touchTimer = undefined
    }
    this.touchDirty = false
    try {
      const devices = snapshot?.devices ?? this.state.devices
      const tokens = snapshot?.tokens ?? this.state.tokens
      const webSessions = snapshot?.webSessions ?? this.state.webSessions
      const disabledOpenTunnels = snapshot?.disabledOpenTunnels ?? this.state.disabledOpenTunnels
      const revokedOpenTunnels = snapshot?.revokedOpenTunnels ?? this.state.revokedOpenTunnels
      const openTunnelNames = snapshot?.openTunnelNames ?? this.state.openTunnelNames
      const pairingSessions = snapshot?.pairingSessions ?? this.state.pairingSessions
      const memberships = snapshot?.memberships ?? this.state.memberships
      const pairingAudit = snapshot?.pairingAudit ?? this.state.pairingAudit
      const header = JSON.stringify({
        version: this.state.version,
        account: this.state.account,
        salt: this.state.salt,
        verifier: this.state.verifier,
        devices,
        webSessions,
        disabledOpenTunnels,
        revokedOpenTunnels,
        openTunnelNames,
        pairingSessions,
        memberships,
        pairingAudit,
      })
      const tokenKeys = Object.keys(tokens)
      const parts: string[] = [header.slice(0, -1), ',"tokens":{']
      for (let i = 0; i < tokenKeys.length; i += TOKEN_SERIALIZE_CHUNK_SIZE) {
        if (i > 0) await new Promise<void>(resolve => setImmediate(resolve))
        const end = Math.min(i + TOKEN_SERIALIZE_CHUNK_SIZE, tokenKeys.length)
        const chunk: string[] = []
        for (let j = i; j < end; j++) {
          const key = tokenKeys[j]!
          const value = tokens[key]
          if (value === undefined) continue
          chunk.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`)
        }
        if (chunk.length > 0) {
          if (parts.length > 2) parts.push(',')
          parts.push(chunk.join(','))
        }
      }
      parts.push('}}')
      const payload = parts.join('')
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, payload, { mode: 0o600 })
      await rename(tmp, this.file)
    } catch (error) {
      if (hadPendingTouch) {
        this.touchDirty = true
        if (hadPendingTimer && !options?.fromTouchTimer) this.scheduleTouchFlush()
      }
      throw error
    }
  }
  get(id: string): SavedDevice {
    const d = Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    return d
  }
  list(): SavedDevice[] { return Object.values(this.state.devices).filter(d => !d.revoked) }
  activeWebSessionCount(now = Date.now()): number {
    let count = 0
    for (const key in this.state.webSessions) {
      if (!Object.hasOwn(this.state.webSessions, key)) continue
      if (this.state.webSessions[key]!.expires > now) count++
    }
    return count
  }
  hasValidWebSession(tokenHash: string, now = Date.now()): boolean {
    if (!Object.hasOwn(this.state.webSessions, tokenHash)) return false
    return this.state.webSessions[tokenHash]!.expires > now
  }
  isOpenTunnelDisabled(id: string): boolean {
    return Object.hasOwn(this.state.disabledOpenTunnels, id)
  }
  disabledOpenTunnelIds(): Record<string, number> {
    return { ...this.state.disabledOpenTunnels }
  }
  /** Persist or clear a disabled OpenTunnel tunnel ID. `disabledAt === null` clears it. */
  async setOpenTunnelDisabled(id: string, disabledAt: number | null): Promise<void> {
    if (typeof id !== 'string' || !OPEN_TUNNEL_ID_PATTERN.test(id)) throw new ApiError('INVALID_MESSAGE')
    await this.enqueue(async () => {
      const candidate: Record<string, number> = { ...this.state.disabledOpenTunnels }
      if (disabledAt === null) delete candidate[id]
      else candidate[id] = disabledAt
      await this.save({ disabledOpenTunnels: candidate })
      this.state.disabledOpenTunnels = candidate
    })
  }
  isOpenTunnelRevoked(id: string): boolean {
    return Object.hasOwn(this.state.revokedOpenTunnels, id)
  }
  revokedOpenTunnelIds(): Record<string, number> {
    return { ...this.state.revokedOpenTunnels }
  }
  /** Permanently revoke an OpenTunnel ID and clear its disable/name records atomically. */
  async revokeOpenTunnel(id: string): Promise<void> {
    if (typeof id !== 'string' || !OPEN_TUNNEL_ID_PATTERN.test(id)) throw new ApiError('INVALID_MESSAGE')
    await this.enqueue(async () => {
      const candidateRevoked: Record<string, number> = { ...this.state.revokedOpenTunnels, [id]: Date.now() }
      const candidateDisabled: Record<string, number> = { ...this.state.disabledOpenTunnels }
      delete candidateDisabled[id]
      const candidateNames: Record<string, string> = { ...this.state.openTunnelNames }
      delete candidateNames[id]
      await this.save({
        revokedOpenTunnels: candidateRevoked,
        disabledOpenTunnels: candidateDisabled,
        openTunnelNames: candidateNames,
      })
      this.state.revokedOpenTunnels = candidateRevoked
      this.state.disabledOpenTunnels = candidateDisabled
      this.state.openTunnelNames = candidateNames
    })
  }
  getOpenTunnelName(id: string): string | undefined {
    if (typeof id !== 'string' || !OPEN_TUNNEL_ID_PATTERN.test(id)) throw new ApiError('INVALID_MESSAGE')
    return Object.hasOwn(this.state.openTunnelNames, id) ? this.state.openTunnelNames[id] : undefined
  }
  /** Persist a trimmed, non-empty custom display name (max 80 characters) for an OpenTunnel ID. */
  async setOpenTunnelName(id: string, name: string): Promise<void> {
    if (typeof id !== 'string' || !OPEN_TUNNEL_ID_PATTERN.test(id)) throw new ApiError('INVALID_MESSAGE')
    if (typeof name !== 'string') throw new ApiError('INVALID_MESSAGE')
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 80) throw new ApiError('INVALID_MESSAGE')
    await this.enqueue(async () => {
      const candidate: Record<string, string> = { ...this.state.openTunnelNames, [id]: trimmed }
      await this.save({ openTunnelNames: candidate })
      this.state.openTunnelNames = candidate
    })
  }
  async createWebSession(tokenHash: string, expires: number): Promise<void> {
    await this.enqueue(async () => {
      const now = Date.now()
      const candidate: Record<string, SavedWebSession> = {}
      for (const key in this.state.webSessions) {
        if (!Object.hasOwn(this.state.webSessions, key)) continue
        const value = this.state.webSessions[key]!
        if (value.expires <= now) continue
        candidate[key] = value
      }
      if (!Object.hasOwn(candidate, tokenHash) && Object.keys(candidate).length >= MAX_WEB_SESSIONS) {
        throw new ApiError('RATE_LIMITED', 429)
      }
      candidate[tokenHash] = { expires }
      await this.save({ webSessions: candidate })
      this.state.webSessions = candidate
    })
  }
  async deleteWebSession(tokenHash: string): Promise<void> {
    // In-memory-only sessions are never in the persisted map; skip the write
    // queue so logout stays immediate even while a durable save is pending.
    if (!Object.hasOwn(this.state.webSessions, tokenHash)) return
    await this.enqueue(async () => {
      if (!Object.hasOwn(this.state.webSessions, tokenHash)) return
      const candidate: Record<string, SavedWebSession> = { ...this.state.webSessions }
      delete candidate[tokenHash]
      await this.save({ webSessions: candidate })
      this.state.webSessions = candidate
    })
  }
  async register(descriptor: AccountDeviceDescriptor, options?: { allowExisting?: boolean; authorize?: () => void }): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const allowExisting = options?.allowExisting ?? true
      const old = Object.hasOwn(this.state.devices, descriptor.deviceId) ? this.state.devices[descriptor.deviceId] : undefined
      if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
      if (old && (old.pairingRestricted === true || old.accountKind === 'device_only' || (old.ownerId !== undefined && old.ownerId !== this.account))) {
        throw new ApiError('PAIRING_REQUIRED', 403)
      }
      if (old && !allowExisting) throw new ApiError('INVALID_MESSAGE', 409)
      if (old && (old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
      if (Object.values(this.state.devices).some(d => d.descriptor.deviceId !== descriptor.deviceId && d.descriptor.identityKey === descriptor.identityKey)) {
        throw new ApiError(allowExisting ? 'PEER_IDENTITY_MISMATCH' : 'INVALID_MESSAGE', 409)
      }
      if (!old && this.list().length >= MAX_DEVICES) throw new ApiError('RATE_LIMITED', 429)
      const oldLastSeenAt = old?.lastSeenAt ?? 0
      const oldClientVersion = old?.descriptor.clientVersion
      const oldHarnessVersion = old?.descriptor.role === 'host' ? old.descriptor.harnessVersion : undefined
      const candidateDevice: SavedDevice = {
        descriptor: { ...descriptor }, revoked: false, lastSeenAt: oldLastSeenAt,
        ownerId: old ? (old.ownerId ?? this.account) : this.account,
        accountKind: old ? (old.accountKind ?? 'standard') : 'standard',
        pairingRestricted: old ? old.pairingRestricted === true : false,
        inboundOnly: old ? old.inboundOnly === true : false,
        ...(old?.deepseekUserIdDigest ? { deepseekUserIdDigest: old.deepseekUserIdDigest } : {}),
      }
      const candidateDevices: Record<string, SavedDevice> = { ...this.state.devices, [descriptor.deviceId]: candidateDevice }
      const { tokens: candidateTokens, issued } = this.prepareIssue(
        descriptor.deviceId,
        undefined,
        undefined,
        old ? descriptor.deviceId : undefined,
      )
      await this.save({ devices: candidateDevices, tokens: candidateTokens })
      const committedDescriptor: AccountDeviceDescriptor = { ...descriptor }
      let committedLastSeenAt = oldLastSeenAt
      if (old) {
        committedLastSeenAt = Math.max(oldLastSeenAt, old.lastSeenAt)
        if (old.descriptor.clientVersion !== oldClientVersion) {
          committedDescriptor.clientVersion = old.descriptor.clientVersion
        }
        if (old.descriptor.role === 'host' && committedDescriptor.role === 'host' && old.descriptor.harnessVersion !== oldHarnessVersion) {
          committedDescriptor.harnessVersion = old.descriptor.harnessVersion
        }
      }
      this.state.devices[descriptor.deviceId] = {
        ...candidateDevice,
        descriptor: committedDescriptor,
        revoked: false,
        lastSeenAt: committedLastSeenAt,
      }
      this.state.tokens = candidateTokens
      if (old) this.onInvalidate(descriptor.deviceId)
      return issued
    })
  }
  private prepareIssue(
    deviceId: string,
    refreshTokenExpiresAt = Date.now() + 30 * 86400_000,
    previous?: { token: string; record: SavedToken },
    excludeDeviceId?: string,
  ): { tokens: Record<string, SavedToken>; issued: IssuedTokens } {
    const now = Date.now()
    const tokens: Record<string, SavedToken> = {}
    let tokenCount = 0
    const spent: string[] = []
    let otherLiveChain = false
    for (const key in this.state.tokens) {
      if (!Object.hasOwn(this.state.tokens, key)) continue
      const value = this.state.tokens[key]!
      if (value.expires <= now) continue
      if (excludeDeviceId && value.deviceId === excludeDeviceId) continue
      if (previous && value.kind === 'refresh' && value.deviceId === deviceId && value.expires === refreshTokenExpiresAt) {
        if (value.used) spent.push(key)
        else if (value !== previous.record) otherLiveChain = true
      }
      tokens[key] = value
      tokenCount++
    }
    // Once the sole live refresh rotates, none of its ancestors can recover
    // again. Legacy stores may have multiple chains with the same expiry.
    // Compact only this candidate snapshot, before checking the global cap.
    if (!otherLiveChain && spent.length > 0) {
      // Keep one rejection-only digest for the prior generation's expiry error.
      const rejected = spent.pop()!
      tokens[rejected] = { kind: 'refresh', deviceId, expires: refreshTokenExpiresAt, used: true }
      for (const key of spent) delete tokens[key]
      tokenCount -= spent.length
    }
    if (tokenCount + 2 > 16384) throw new ApiError('RATE_LIMITED', 429)
    const accessTokenExpiresAt = now + 60 * 60_000
    const nonce = secret()
    const { accessToken, refreshToken } = previous
      ? successor(previous.token, nonce, deviceId)
      : { accessToken: secret(), refreshToken: secret() }
    if (previous) tokens[hash(previous.token)] = {
      ...previous.record, used: true, recovery: { nonce, accessExpires: accessTokenExpiresAt },
    }
    tokens[hash(accessToken)] = { kind: 'access', deviceId, expires: accessTokenExpiresAt, used: false }
    tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, expires: refreshTokenExpiresAt, used: false }
    return { tokens, issued: { accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt } }
  }
  authenticate(token: string): SavedDevice {
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'access') throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    return this.get(record.deviceId)
  }
  async refresh(deviceId: string, token: string): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      this.get(deviceId)
      const record = this.state.tokens[hash(token)]
      if (!record || record.kind !== 'refresh' || record.deviceId !== deviceId) throw new ApiError('AUTH_INVALID', 401)
      if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
      if (!record.used) {
        const { tokens: candidateTokens, issued } = this.prepareIssue(deviceId, record.expires, { token, record })
        // Commit consumption, recovery metadata and the successor together. A failed
        // write must leave the previous token usable both in memory and after restart.
        await this.save({ tokens: candidateTokens })
        this.state.tokens = candidateTokens
        return issued
      }
      // Legacy consumed tokens have no recovery record. Reject them without
      // invalidating credentials that may already be in use by this device.
      if (!record.recovery) throw new ApiError('AUTH_INVALID', 401)
      const pair = successor(token, record.recovery.nonce, deviceId)
      const next = this.state.tokens[hash(pair.refreshToken)]
      if (!next || next.kind !== 'refresh' || next.deviceId !== deviceId || next.expires !== record.expires) {
        throw new ApiError('INTERNAL_ERROR', 503)
      }
      if (next.used) throw new ApiError('AUTH_INVALID', 401)
      const access = this.state.tokens[hash(pair.accessToken)]
      if (access ? access.kind !== 'access' || access.deviceId !== deviceId || access.expires !== record.recovery.accessExpires
        : record.recovery.accessExpires > Date.now()) throw new ApiError('INTERNAL_ERROR', 503)
      // Return the original expiry, including an expired access bearer. The
      // recovered, still-valid refresh token can then rotate normally.
      return { ...pair, accessTokenExpiresAt: record.recovery.accessExpires, refreshTokenExpiresAt: next.expires }
    })
  }
  async invalidate(deviceId: string): Promise<void> {
    await this.enqueue(async () => {
      const candidateTokens: Record<string, SavedToken> = {}
      for (const key in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, key)) continue
        const value = this.state.tokens[key]!
        if (value.deviceId !== deviceId) candidateTokens[key] = value
      }
      await this.save({ tokens: candidateTokens })
      this.state.tokens = candidateTokens
      this.onInvalidate(deviceId)
    })
  }
  async revoke(id: string, options?: { authorize?: () => void }): Promise<void> {
    await this.enqueue(async () => {
      options?.authorize?.()
      const device = this.get(id)
      const now = Date.now()
      const candidateDevices: Record<string, SavedDevice> = { ...this.state.devices, [id]: { ...device, revoked: true } }
      const candidateTokens: Record<string, SavedToken> = {}
      for (const key in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, key)) continue
        const value = this.state.tokens[key]!
        if (value.deviceId !== id) candidateTokens[key] = value
      }
      const candidateMemberships: Record<string, SavedMembership> = {}
      for (const [key, entry] of Object.entries(this.state.memberships)) {
        if (entry.hostDeviceId === id || entry.clientDeviceId === id) {
          candidateMemberships[key] = entry.revokedAt === null ? { ...entry, revokedAt: now } : entry
        } else {
          candidateMemberships[key] = entry
        }
      }
      const candidateSessions: Record<string, SavedPairingSession> = {}
      for (const [sessionId, session] of Object.entries(this.state.pairingSessions)) {
        if (session.host.deviceId === id || session.mobile?.deviceId === id) continue
        candidateSessions[sessionId] = session
      }
      const audit = this.prunePairingAudit(this.state.pairingAudit, now)
      await this.save({
        devices: candidateDevices,
        tokens: candidateTokens,
        memberships: candidateMemberships,
        pairingSessions: candidateSessions,
        pairingAudit: audit,
      })
      device.revoked = true
      this.state.tokens = candidateTokens
      this.state.memberships = candidateMemberships
      this.state.pairingSessions = candidateSessions
      this.state.pairingAudit = audit
      this.onInvalidate(id)
    })
  }
  async rename(id: string, name: string, options?: { authorize?: () => void }): Promise<SavedDevice> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const device = this.get(id)
      const candidateDevices: Record<string, SavedDevice> = {
        ...this.state.devices,
        [id]: { ...device, descriptor: { ...device.descriptor, name } },
      }
      await this.save({ devices: candidateDevices })
      device.descriptor.name = name
      return { ...device, descriptor: { ...device.descriptor } }
    })
  }
  private ownerOf(device: SavedDevice): string {
    return device.ownerId ?? this.account
  }

  private pairKey(hostDeviceId: string, clientDeviceId: string): string {
    return `${hostDeviceId}|${clientDeviceId}`
  }

  private prunePairingAudit(audit: SavedPairingAudit[], now: number): SavedPairingAudit[] {
    const cutoff = now - PAIRING_AUDIT_RETENTION_MS
    return audit.filter(entry => entry.at >= cutoff)
  }

  private appendPairingAudit(
    audit: SavedPairingAudit[],
    entry: SavedPairingAudit,
    now: number,
  ): SavedPairingAudit[] {
    return [...this.prunePairingAudit(audit, now), entry]
  }

  private cleanupPairingSessions(
    sessions: Record<string, SavedPairingSession>,
    now: number,
  ): { sessions: Record<string, SavedPairingSession>; changed: boolean } {
    let changed = false
    const next: Record<string, SavedPairingSession> = {}
    for (const [id, session] of Object.entries(sessions)) {
      if (now >= session.recoverUntil) {
        changed = true
        continue
      }
      if ((session.state === 'created' || session.state === 'claimed' || session.state === 'approved') && now >= session.expiresAt) {
        next[id] = { ...session, state: 'expired', verificationCodeEnc: null, credentialsEnc: null }
        changed = true
        continue
      }
      next[id] = session
    }
    return { sessions: changed ? next : sessions, changed }
  }

  private async pairingSessionsForRequest(now: number): Promise<Record<string, SavedPairingSession>> {
    const cleaned = this.cleanupPairingSessions(this.state.pairingSessions, now)
    const audit = this.prunePairingAudit(this.state.pairingAudit, now)
    const auditChanged = audit.length !== this.state.pairingAudit.length
    if (!cleaned.changed && !auditChanged) return cleaned.sessions
    await this.save({ pairingSessions: cleaned.sessions, pairingAudit: audit })
    this.state.pairingSessions = cleaned.sessions
    this.state.pairingAudit = audit
    return cleaned.sessions
  }

  private generateVerificationCode(): string {
    return String(randomInt(0, 100_000_000)).padStart(8, '0')
  }

  private safeHexEqual(left: string | null, right: string): boolean {
    if (left === null) return false
    const a = Buffer.from(left, 'utf8')
    const b = Buffer.from(right, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  private verifySessionProof(
    session: SavedPairingSession,
    side: PairingSide,
    exactPath: string,
    rootText: string,
    proof: string,
    devicePublicKeyOverride?: string,
  ): void {
    const devicePublicKey = devicePublicKeyOverride
      ?? (side === 'host' ? session.host.identityKey : session.mobile?.identityKey)
    if (devicePublicKey === undefined) throw new ApiError('PAIRING_PROOF_INVALID', 401)
    let serverPrivateKey: string
    try {
      serverPrivateKey = this.pairing.decrypt(session.serverPrivateKeyEnc, `pairing:${session.sessionId}:server-key`)
    } catch {
      throw new ApiError('PAIRING_PROOF_INVALID', 401)
    }
    if (!verifyPairingProof({
      serverPrivateKey,
      devicePublicKey,
      sessionId: session.sessionId,
      side,
      exactPath,
      rootText,
      proof,
    })) {
      throw new ApiError('PAIRING_PROOF_INVALID', 401)
    }
  }

  private pairingDeviceConflict(device: PairingDevice, role: 'host' | 'client'): boolean {
    const existing = Object.hasOwn(this.state.devices, device.deviceId) ? this.state.devices[device.deviceId] : undefined
    if (existing) {
      return existing.revoked || existing.descriptor.role !== role || existing.descriptor.identityKey !== device.identityKey
    }
    return Object.values(this.state.devices)
      .some(d => d.descriptor.deviceId !== device.deviceId && d.descriptor.identityKey === device.identityKey)
  }

  private recoverPairingCredentials(session: SavedPairingSession, side: PairingSide): PairingCredentials {
    if (!session.credentialsEnc || !session.mobile) throw new ApiError('PAIRING_NOT_FOUND', 404)
    const hostDevice = this.state.devices[session.host.deviceId]
    const mobileDevice = this.state.devices[session.mobile.deviceId]
    if (!hostDevice || hostDevice.revoked || !mobileDevice || mobileDevice.revoked) throw new ApiError('PAIRING_NOT_FOUND', 404)
    if (!this.hasActiveRelation(session.host.deviceId, session.mobile.deviceId)) throw new ApiError('PAIRING_NOT_FOUND', 404)
    const encrypted = side === 'host' ? session.credentialsEnc.host : session.credentialsEnc.mobile
    try {
      return JSON.parse(this.pairing.decrypt(encrypted, `pairing:${session.sessionId}:credentials:${side}`)) as PairingCredentials
    } catch {
      throw new ApiError('PAIRING_NOT_FOUND', 404)
    }
  }

  private pairingStatusResponse(session: SavedPairingSession, side: PairingSide): PairingStatusResponse {
    const credentials = session.state === 'completed' ? this.recoverPairingCredentials(session, side) : null
    return {
      v: 1,
      sessionId: session.sessionId,
      state: session.state as PairingState,
      expiresAt: session.expiresAt,
      recoverUntil: session.recoverUntil,
      failureReason: session.failureReason,
      attemptConsumed: session.attemptConsumed,
      submissionId: side === 'host' ? session.submissionId : null,
      host: session.host as PairingDevice,
      mobile: session.mobile as PairingDevice | null,
      credentials,
    }
  }

  async createPairingSession(host: PairingDevice, deepseekUserId?: string): Promise<PairingCreatedResponse> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const active = Object.values(sessions).filter(session =>
        (session.state === 'created' || session.state === 'claimed' || session.state === 'approved')
        && session.expiresAt > now).length
      if (active >= PAIRING_MAX_ACTIVE_SESSIONS) throw new ApiError('PAIRING_BUSY', 429)
      if (this.pairingDeviceConflict(host, 'host')) throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
      const keys = generateX25519KeyPair()
      const scanSecret = secret()
      const sessionId = randomUUID()
      const expiresAt = now + PAIRING_SESSION_TTL_MS
      const recoverUntil = expiresAt + PAIRING_RECOVERY_WINDOW_MS
      const session: SavedPairingSession = {
        v: 1,
        sessionId,
        createdAt: now,
        expiresAt,
        recoverUntil,
        state: 'created',
        failureReason: null,
        host,
        mobile: null,
        serverPublicKey: keys.publicKey,
        serverPrivateKeyEnc: this.pairing.encrypt(keys.privateKey, `pairing:${sessionId}:server-key`),
        scanSecretHash: hash(scanSecret),
        verificationCodeEnc: null,
        attemptConsumed: false,
        submissionId: null,
        submissionHmac: null,
        submissionResult: null,
        claimHmac: null,
        hostDeepseekDigest: deepseekUserId === undefined ? null : this.pairing.hmac('deepseek-user-id', deepseekUserId),
        mobileDeepseekDigest: null,
        credentialsEnc: null,
        account: null,
        accountKind: null,
        membershipId: null,
      }
      const nextSessions = { ...sessions, [sessionId]: session }
      const audit = this.appendPairingAudit(this.state.pairingAudit, {
        sessionId, event: 'created', deviceId: host.deviceId, at: now,
      }, now)
      await this.save({ pairingSessions: nextSessions, pairingAudit: audit })
      this.state.pairingSessions = nextSessions
      this.state.pairingAudit = audit
      return { v: 1, sessionId, expiresAt, serverPublicKey: keys.publicKey, scanSecret, host }
    })
  }

  async resolvePairingSession(ticket: string): Promise<PairingCreatedResponse> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const ticketHash = hash(ticket)
      const session = Object.values(sessions).find(entry =>
        entry.state === 'created' && entry.expiresAt > now && this.safeHexEqual(entry.scanSecretHash, ticketHash))
      if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
      return {
        v: 1,
        sessionId: session.sessionId,
        expiresAt: session.expiresAt,
        serverPublicKey: session.serverPublicKey,
        scanSecret: ticket,
        host: session.host as PairingDevice,
      }
    })
  }

  async claimPairingSession(input: {
    sessionId: string
    exactPath: string
    rootText: string
    proof: string
    scanSecret: string
    device: PairingDevice
    deepseekUserId?: string
  }): Promise<{ state: 'claimed'; verificationCode: string; expiresAt: number }> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const session = sessions[input.sessionId]
      if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
      this.verifySessionProof(session, 'mobile', input.exactPath, input.rootText, input.proof, input.device.identityKey)
      if (!this.safeHexEqual(session.scanSecretHash, hash(input.scanSecret))) throw new ApiError('PAIRING_SCAN_INVALID', 401)
      if (session.state === 'created') {
        if (input.device.deviceId === session.host.deviceId || input.device.identityKey === session.host.identityKey) {
          throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
        }
        if (this.pairingDeviceConflict(input.device, 'client')) throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
        const verificationCode = this.generateVerificationCode()
        const updated: SavedPairingSession = {
          ...session,
          state: 'claimed',
          mobile: input.device,
          verificationCodeEnc: this.pairing.encrypt(verificationCode, `pairing:${session.sessionId}:verification-code`),
          claimHmac: this.pairing.hmac('claim-request', input.rootText),
          mobileDeepseekDigest: input.deepseekUserId === undefined
            ? null
            : this.pairing.hmac('deepseek-user-id', input.deepseekUserId),
        }
        const nextSessions = { ...sessions, [session.sessionId]: updated }
        const audit = this.appendPairingAudit(this.state.pairingAudit, {
          sessionId: session.sessionId, event: 'claimed', deviceId: input.device.deviceId, at: now,
        }, now)
        await this.save({ pairingSessions: nextSessions, pairingAudit: audit })
        this.state.pairingSessions = nextSessions
        this.state.pairingAudit = audit
        return { state: 'claimed', verificationCode, expiresAt: updated.expiresAt }
      }
      if (session.state === 'claimed') {
        const sameRequest = session.mobile !== null
          && session.mobile.deviceId === input.device.deviceId
          && session.mobile.identityKey === input.device.identityKey
          && this.safeHexEqual(session.claimHmac, this.pairing.hmac('claim-request', input.rootText))
        if (!sameRequest) throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
        if (session.verificationCodeEnc === null) throw new ApiError('PAIRING_CLOSED', 409)
        let verificationCode: string
        try {
          verificationCode = this.pairing.decrypt(session.verificationCodeEnc, `pairing:${session.sessionId}:verification-code`)
        } catch {
          throw new ApiError('PAIRING_CLOSED', 409)
        }
        return { state: 'claimed', verificationCode, expiresAt: session.expiresAt }
      }
      throw new ApiError('PAIRING_CLOSED', 409)
    })
  }

  async getPairingStatus(input: {
    sessionId: string
    side: PairingSide
    exactPath: string
    rootText: string
    proof: string
  }): Promise<PairingStatusResponse> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const session = sessions[input.sessionId]
      if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
      this.verifySessionProof(session, input.side, input.exactPath, input.rootText, input.proof)
      return this.pairingStatusResponse(session, input.side)
    })
  }

  async confirmPairingSession(input: {
    sessionId: string
    exactPath: string
    rootText: string
    proof: string
    submissionId: string
    verificationCode: string
  }): Promise<PairingStatusResponse> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const session = sessions[input.sessionId]
      if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
      this.verifySessionProof(session, 'host', input.exactPath, input.rootText, input.proof)
      const requestHmac = this.pairing.hmac('confirm-request', input.rootText)
      if (session.attemptConsumed) {
        const sameRequest = session.submissionId === input.submissionId
          && this.safeHexEqual(session.submissionHmac, requestHmac)
        if (!sameRequest) throw new ApiError('PAIRING_ATTEMPT_USED', 409)
        if (session.state === 'approved') return await this.completeApprovedPairingLocked(session, now)
        if (session.state === 'completed' || session.state === 'failed' || session.state === 'cancelled' || session.state === 'expired') {
          return this.pairingStatusResponse(session, 'host')
        }
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      if (session.state === 'created') throw new ApiError('PAIRING_NOT_CLAIMED', 409)
      if (session.state !== 'claimed') throw new ApiError('PAIRING_CLOSED', 409)
      if (session.verificationCodeEnc === null) throw new ApiError('PAIRING_CLOSED', 409)
      let expected: string
      try {
        expected = this.pairing.decrypt(session.verificationCodeEnc, `pairing:${session.sessionId}:verification-code`)
      } catch {
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      const consumed = Buffer.from(expected, 'utf8')
      const provided = Buffer.from(input.verificationCode, 'utf8')
      const matches = consumed.length === provided.length && timingSafeEqual(consumed, provided)
      const updated: SavedPairingSession = {
        ...session,
        state: matches ? 'approved' : 'failed',
        failureReason: matches ? null : 'verification_failed',
        attemptConsumed: true,
        submissionId: input.submissionId,
        submissionHmac: requestHmac,
        submissionResult: matches ? 'approved' : 'failed',
        verificationCodeEnc: null,
        credentialsEnc: null,
      }
      const nextSessions = { ...sessions, [session.sessionId]: updated }
      const audit = this.appendPairingAudit(this.state.pairingAudit, {
        sessionId: session.sessionId,
        event: matches ? 'confirm_approved' : 'confirm_failed',
        deviceId: session.host.deviceId,
        at: now,
      }, now)
      await this.save({ pairingSessions: nextSessions, pairingAudit: audit })
      this.state.pairingSessions = nextSessions
      this.state.pairingAudit = audit
      if (!matches) return this.pairingStatusResponse(updated, 'host')
      return await this.completeApprovedPairingLocked(updated, now)
    })
  }

  private async completeApprovedPairingLocked(session: SavedPairingSession, now: number): Promise<PairingStatusResponse> {
    const binding = this.buildPairingBinding(session, now)
    if ('failureReason' in binding) {
      const failed: SavedPairingSession = {
        ...session,
        state: 'failed',
        failureReason: binding.failureReason,
        verificationCodeEnc: null,
        credentialsEnc: null,
      }
      const nextSessions = { ...this.state.pairingSessions, [session.sessionId]: failed }
      const audit = this.appendPairingAudit(this.state.pairingAudit, {
        sessionId: session.sessionId,
        event: `failed:${binding.failureReason}`,
        deviceId: session.host.deviceId,
        at: now,
      }, now)
      await this.save({ pairingSessions: nextSessions, pairingAudit: audit })
      this.state.pairingSessions = nextSessions
      this.state.pairingAudit = audit
      return this.pairingStatusResponse(failed, 'host')
    }
    const credentialsEnc = {
      host: this.pairing.encrypt(JSON.stringify(binding.hostCredentials), `pairing:${session.sessionId}:credentials:host`),
      mobile: this.pairing.encrypt(JSON.stringify(binding.mobileCredentials), `pairing:${session.sessionId}:credentials:mobile`),
    }
    const completed: SavedPairingSession = {
      ...session,
      state: 'completed',
      failureReason: null,
      attemptConsumed: true,
      verificationCodeEnc: null,
      credentialsEnc,
      account: binding.account,
      accountKind: binding.accountKind,
      membershipId: binding.membership.membershipId,
    }
    const nextSessions = { ...this.state.pairingSessions, [session.sessionId]: completed }
    const nextMemberships = { ...this.state.memberships, [this.pairKey(binding.membership.hostDeviceId, binding.membership.clientDeviceId)]: binding.membership }
    const audit = this.appendPairingAudit(this.state.pairingAudit, {
      sessionId: session.sessionId,
      event: 'completed',
      deviceId: session.host.deviceId,
      at: now,
    }, now)
    await this.save({
      devices: binding.devices,
      tokens: binding.tokens,
      memberships: nextMemberships,
      pairingSessions: nextSessions,
      pairingAudit: audit,
    })
    this.state.devices = binding.devices
    this.state.tokens = binding.tokens
    this.state.memberships = nextMemberships
    this.state.pairingSessions = nextSessions
    this.state.pairingAudit = audit
    return this.pairingStatusResponse(completed, 'host')
  }

  private buildPairingBinding(session: SavedPairingSession, now: number):
    | { failureReason: string }
    | {
        devices: Record<string, SavedDevice>
        tokens: Record<string, SavedToken>
        membership: SavedMembership
        hostCredentials: PairingCredentials
        mobileCredentials: PairingCredentials
        account: string
        accountKind: PairingAccountKind
      } {
    if (session.mobile === null) return { failureReason: 'PAIRING_DEVICE_CONFLICT' }
    const host = session.host as PairingDevice
    const mobile = session.mobile as PairingDevice
    const existingHost = Object.hasOwn(this.state.devices, host.deviceId) ? this.state.devices[host.deviceId] : undefined
    const existingMobile = Object.hasOwn(this.state.devices, mobile.deviceId) ? this.state.devices[mobile.deviceId] : undefined
    if (existingHost && (existingHost.revoked || existingHost.descriptor.role !== 'host' || existingHost.descriptor.identityKey !== host.identityKey)) {
      return { failureReason: 'PAIRING_DEVICE_CONFLICT' }
    }
    if (existingMobile && (existingMobile.revoked || existingMobile.descriptor.role !== 'client' || existingMobile.descriptor.identityKey !== mobile.identityKey)) {
      return { failureReason: 'PAIRING_DEVICE_CONFLICT' }
    }
    for (const record of Object.values(this.state.devices)) {
      const id = record.descriptor.deviceId
      if (id === host.deviceId || id === mobile.deviceId) continue
      if (record.descriptor.identityKey === host.identityKey || record.descriptor.identityKey === mobile.identityKey) {
        return { failureReason: 'PAIRING_DEVICE_CONFLICT' }
      }
    }
    if (host.deviceId === mobile.deviceId || host.identityKey === mobile.identityKey) {
      return { failureReason: 'PAIRING_DEVICE_CONFLICT' }
    }
    const hostOwner = existingHost ? this.ownerOf(existingHost) : undefined
    const mobileOwner = existingMobile ? this.ownerOf(existingMobile) : undefined
    if (hostOwner !== undefined && mobileOwner !== undefined && hostOwner !== mobileOwner) {
      return { failureReason: 'PAIRING_ACCOUNT_CONFLICT' }
    }
    const account = hostOwner ?? mobileOwner ?? `dsh-device:${randomUUID()}`
    const accountKind: PairingAccountKind = account === this.account ? 'standard' : 'device_only'
    const newDeviceCount = (existingHost ? 0 : 1) + (existingMobile ? 0 : 1)
    if (this.list().length + newDeviceCount > MAX_DEVICES) return { failureReason: 'HOST_DEVICE_LIMIT_REACHED' }
    const tokens: Record<string, SavedToken> = {}
    for (const key in this.state.tokens) {
      if (!Object.hasOwn(this.state.tokens, key)) continue
      const value = this.state.tokens[key]!
      if (value.expires > now) tokens[key] = value
    }
    if (Object.keys(tokens).length + 4 > 16384) return { failureReason: 'HOST_DEVICE_LIMIT_REACHED' }
    const issueTokens = (deviceId: string): PairingTokenPair => {
      const accessTokenExpiresAt = now + 60 * 60_000
      const refreshTokenExpiresAt = now + 30 * 86400_000
      const accessToken = secret()
      const refreshToken = secret()
      tokens[hash(accessToken)] = { kind: 'access', deviceId, expires: accessTokenExpiresAt, used: false }
      tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, expires: refreshTokenExpiresAt, used: false }
      return { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt }
    }
    const hostTokens = issueTokens(host.deviceId)
    const mobileTokens = issueTokens(mobile.deviceId)
    const hostDescriptor: AccountDeviceDescriptor = existingHost
      ? { ...existingHost.descriptor }
      : {
          deviceId: host.deviceId,
          name: host.name,
          role: 'host',
          platform: host.platform,
          identityKey: host.identityKey,
          clientVersion: host.clientVersion ?? 'unknown',
          ...(host.harnessVersion === null ? {} : { harnessVersion: host.harnessVersion }),
        }
    const mobileDescriptor: AccountDeviceDescriptor = existingMobile
      ? { ...existingMobile.descriptor }
      : {
          deviceId: mobile.deviceId,
          name: mobile.name,
          role: 'client',
          platform: mobile.platform,
          identityKey: mobile.identityKey,
          clientVersion: mobile.clientVersion ?? 'unknown',
        }
    const hostDigest = existingHost?.deepseekUserIdDigest
      ?? (session.hostDeepseekDigest === null ? undefined : { digest: session.hostDeepseekDigest, verified: false as const })
    const mobileDigest = existingMobile?.deepseekUserIdDigest
      ?? (session.mobileDeepseekDigest === null ? undefined : { digest: session.mobileDeepseekDigest, verified: false as const })
    const savedHost: SavedDevice = {
      descriptor: hostDescriptor,
      revoked: false,
      lastSeenAt: existingHost?.lastSeenAt ?? 0,
      ownerId: existingHost?.ownerId ?? account,
      accountKind: existingHost?.accountKind ?? accountKind,
      pairingRestricted: existingHost ? existingHost.pairingRestricted === true : true,
      inboundOnly: existingHost ? existingHost.inboundOnly === true : true,
      ...(hostDigest ? { deepseekUserIdDigest: hostDigest } : {}),
    }
    const savedMobile: SavedDevice = {
      descriptor: mobileDescriptor,
      revoked: false,
      lastSeenAt: existingMobile?.lastSeenAt ?? 0,
      ownerId: existingMobile?.ownerId ?? account,
      accountKind: existingMobile?.accountKind ?? accountKind,
      pairingRestricted: existingMobile ? existingMobile.pairingRestricted === true : true,
      inboundOnly: existingMobile ? existingMobile.inboundOnly === true : false,
      ...(mobileDigest ? { deepseekUserIdDigest: mobileDigest } : {}),
    }
    const devices: Record<string, SavedDevice> = {
      ...this.state.devices,
      [host.deviceId]: savedHost,
      [mobile.deviceId]: savedMobile,
    }
    const existingMembership = this.state.memberships[this.pairKey(host.deviceId, mobile.deviceId)]
    const membership: SavedMembership = {
      membershipId: existingMembership?.membershipId ?? randomUUID(),
      hostDeviceId: host.deviceId,
      clientDeviceId: mobile.deviceId,
      authorizedAt: now,
      revokedAt: null,
      source: 'pairing',
      pairingSessionId: session.sessionId,
    }
    const hostCredentials: PairingCredentials = {
      account,
      accountKind,
      device: host,
      inboundOnly: savedHost.inboundOnly === true,
      pairingRestricted: savedHost.pairingRestricted === true,
      tokens: hostTokens,
    }
    const mobileCredentials: PairingCredentials = {
      account,
      accountKind,
      device: mobile,
      inboundOnly: savedMobile.inboundOnly === true,
      pairingRestricted: savedMobile.pairingRestricted === true,
      tokens: mobileTokens,
    }
    return { devices, tokens, membership, hostCredentials, mobileCredentials, account, accountKind }
  }

  async cancelPairingSession(input: {
    sessionId: string
    side: PairingSide
    exactPath: string
    rootText: string
    proof: string
  }): Promise<PairingStatusResponse> {
    return this.enqueue(async () => {
      const now = Date.now()
      const sessions = await this.pairingSessionsForRequest(now)
      const session = sessions[input.sessionId]
      if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
      this.verifySessionProof(session, input.side, input.exactPath, input.rootText, input.proof)
      if (session.state === 'cancelled' || session.state === 'failed' || session.state === 'completed' || session.state === 'expired') {
        return this.pairingStatusResponse(session, input.side)
      }
      const updated: SavedPairingSession = { ...session, state: 'cancelled', verificationCodeEnc: null, credentialsEnc: null }
      const nextSessions = { ...sessions, [session.sessionId]: updated }
      const audit = this.appendPairingAudit(this.state.pairingAudit, {
        sessionId: session.sessionId, event: 'cancelled', deviceId: input.side === 'host' ? session.host.deviceId : session.mobile?.deviceId ?? null, at: now,
      }, now)
      await this.save({ pairingSessions: nextSessions, pairingAudit: audit })
      this.state.pairingSessions = nextSessions
      this.state.pairingAudit = audit
      return this.pairingStatusResponse(updated, input.side)
    })
  }

  hasActiveRelation(deviceA: string, deviceB: string): boolean {
    const a = Object.hasOwn(this.state.devices, deviceA) ? this.state.devices[deviceA] : undefined
    const b = Object.hasOwn(this.state.devices, deviceB) ? this.state.devices[deviceB] : undefined
    if (!a || !b || a.revoked || b.revoked) return false
    if (a.descriptor.role === b.descriptor.role) return false
    const host = a.descriptor.role === 'host' ? a : b
    const client = a.descriptor.role === 'host' ? b : a
    const hostId = host.descriptor.deviceId
    const clientId = client.descriptor.deviceId
    if (this.ownerOf(host) !== this.ownerOf(client)) return false
    const record = this.state.memberships[this.pairKey(hostId, clientId)]
    if (record !== undefined) return record.revokedAt === null
    if ((host.accountKind ?? 'standard') !== 'standard' || (client.accountKind ?? 'standard') !== 'standard') return false
    if (host.pairingRestricted === true || client.pairingRestricted === true) return false
    return true
  }

  listDeviceMemberships(deviceId: string, limit: number, cursor?: string): {
    items: Array<{ membershipId: string; authorizedAt: number; peer: PairingDevice }>
    nextCursor: string | null
  } {
    const source = this.get(deviceId)
    const items: Array<{ membershipId: string; authorizedAt: number; peer: PairingDevice }> = []
    for (const other of Object.values(this.state.devices)) {
      if (other.revoked || other.descriptor.deviceId === deviceId) continue
      if (other.descriptor.role === source.descriptor.role) continue
      if (!this.hasActiveRelation(deviceId, other.descriptor.deviceId)) continue
      const hostId = source.descriptor.role === 'host' ? deviceId : other.descriptor.deviceId
      const clientId = source.descriptor.role === 'host' ? other.descriptor.deviceId : deviceId
      const record = this.state.memberships[this.pairKey(hostId, clientId)]
      const active = record !== undefined && record.revokedAt === null ? record : undefined
      const membershipId = active?.membershipId ?? `auto:${hash(`membership:${hostId}:${clientId}`).slice(0, 32)}`
      const authorizedAt = active?.authorizedAt ?? other.lastSeenAt ?? 0
      const peer: PairingDevice = {
        deviceId: other.descriptor.deviceId,
        name: other.descriptor.name,
        role: other.descriptor.role,
        platform: other.descriptor.platform,
        identityKey: other.descriptor.identityKey,
        clientVersion: other.descriptor.clientVersion ?? null,
        harnessVersion: other.descriptor.role === 'host' ? (other.descriptor.harnessVersion ?? null) : null,
      }
      items.push({ membershipId, authorizedAt, peer })
    }
    items.sort((left, right) => left.membershipId < right.membershipId ? -1 : left.membershipId > right.membershipId ? 1 : 0)
    const filtered = cursor === undefined ? items : items.filter(item => item.membershipId > cursor)
    const page = filtered.slice(0, limit)
    const nextCursor = filtered.length > limit ? page[page.length - 1]!.membershipId : null
    return { items: page, nextCursor }
  }

  async revokeDeviceMembership(callerId: string, peerDeviceId: string): Promise<{ hostDeviceId: string; clientDeviceId: string }> {
    return this.enqueue(async () => {
      const caller = this.get(callerId)
      let peer: SavedDevice
      try {
        peer = this.get(peerDeviceId)
      } catch {
        throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      }
      if (caller.descriptor.role === peer.descriptor.role) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const hostDeviceId = caller.descriptor.role === 'host' ? caller.descriptor.deviceId : peer.descriptor.deviceId
      const clientDeviceId = caller.descriptor.role === 'client' ? caller.descriptor.deviceId : peer.descriptor.deviceId
      if (!this.hasActiveRelation(hostDeviceId, clientDeviceId)) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const now = Date.now()
      const key = this.pairKey(hostDeviceId, clientDeviceId)
      const existing = this.state.memberships[key]
      const entry: SavedMembership = existing
        ? { ...existing, revokedAt: now }
        : {
            membershipId: randomUUID(),
            hostDeviceId,
            clientDeviceId,
            authorizedAt: now,
            revokedAt: now,
            source: 'account',
            pairingSessionId: null,
          }
      const memberships = { ...this.state.memberships, [key]: entry }
      const sessions: Record<string, SavedPairingSession> = {}
      for (const [sessionId, session] of Object.entries(this.state.pairingSessions)) {
        sessions[sessionId] = session.host.deviceId === hostDeviceId && session.mobile?.deviceId === clientDeviceId && session.credentialsEnc !== null
          ? { ...session, credentialsEnc: null }
          : session
      }
      const audit = this.prunePairingAudit(this.state.pairingAudit, now)
      await this.save({ memberships, pairingSessions: sessions, pairingAudit: audit })
      this.state.memberships = memberships
      this.state.pairingSessions = sessions
      this.state.pairingAudit = audit
      return { hostDeviceId, clientDeviceId }
    })
  }

  touch(id: string, clientVersion?: string, harnessVersion?: string): void {
    const d = this.get(id)
    d.lastSeenAt = Date.now()
    if (clientVersion) d.descriptor.clientVersion = clientVersion.slice(0, 64)
    if (d.descriptor.role === 'host' && harnessVersion) d.descriptor.harnessVersion = harnessVersion.slice(0, 64)
    this.touchDirty = true
    this.scheduleTouchFlush()
  }
  async flush(): Promise<void> {
    while (true) {
      await this.writeQueue
      if (this.touchTimer) {
        clearTimeout(this.touchTimer)
        this.touchTimer = undefined
      }
      if (!this.touchDirty) return
      await this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save()
      })
    }
  }
}
