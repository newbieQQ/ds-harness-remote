import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

export const PAIRING_SESSION_TTL_MS = 180_000
export const PAIRING_RECOVERY_WINDOW_MS = 300_000
export const PAIRING_MAX_ACTIVE_SESSIONS = 1000
export const PAIRING_MAX_BODY_BYTES = 8192
export const PAIRING_CREATE_RATE_LIMIT = 5
export const PAIRING_REQUEST_RATE_LIMIT = 120
export const PAIRING_RESOLVE_RATE_LIMIT = 30

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/
const DEVICE_ID_PATTERN = /^(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu

/** Curve25519 small-order public keys that must never be accepted. */
const LOW_ORDER_PUBLIC_KEYS = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
  '4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7',
  'd9ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  'daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  'dbffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
])

export const pairingStateSchema = z.enum(['created', 'claimed', 'approved', 'completed', 'failed', 'cancelled', 'expired'])
export type PairingState = z.infer<typeof pairingStateSchema>
export type PairingSide = 'host' | 'mobile'
export type PairingAccountKind = 'standard' | 'device_only'

export interface PairingDevice {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion: string | null
  harnessVersion: string | null
}

export interface PairingTokenPair {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string
  refreshTokenExpiresAt: number
}

export interface PairingCredentials {
  account: string
  accountKind: PairingAccountKind
  device: PairingDevice
  inboundOnly: boolean
  pairingRestricted: boolean
  tokens: PairingTokenPair
}

export interface PairingCreatedResponse {
  v: 1
  sessionId: string
  expiresAt: number
  serverPublicKey: string
  scanSecret: string
  host: PairingDevice
}

export interface PairingStatusResponse {
  v: 1
  sessionId: string
  state: PairingState
  expiresAt: number
  recoverUntil: number
  failureReason: string | null
  attemptConsumed: boolean
  submissionId: string | null
  host: PairingDevice
  mobile: PairingDevice | null
  credentials: PairingCredentials | null
}

export function decodeCanonicalBase64Url32(text: string): Buffer | undefined {
  if (typeof text !== 'string' || !BASE64URL_32.test(text)) return undefined
  const bytes = Buffer.from(text, 'base64url')
  if (bytes.length !== 32 || bytes.toString('base64url') !== text) return undefined
  return bytes
}

export function isUsableX25519PublicKey(text: string): boolean {
  const bytes = decodeCanonicalBase64Url32(text)
  if (bytes === undefined) return false
  return !LOW_ORDER_PUBLIC_KEYS.has(bytes.toString('hex'))
}

export function isPairingDeviceId(value: string): boolean {
  return DEVICE_ID_PATTERN.test(value)
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function deviceVersionSchema(): z.ZodType<string | null> {
  return z.string().refine(value => utf8Length(value) >= 1 && utf8Length(value) <= 64)
    .nullable()
    .optional()
    .transform(value => value ?? null)
}

function pairingDeviceSchema(role: 'host' | 'client') {
  return z.object({
    deviceId: z.string().max(128).refine(isPairingDeviceId, 'Device ID must be a ULID or UUID.'),
    name: z.string().refine(value => {
      const length = utf8Length(value)
      return length >= 1 && length <= 128 && value.trim().length > 0
    }, 'Device name must contain visible text.'),
    role: z.literal(role),
    platform: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/u),
    identityKey: z.string().refine(isUsableX25519PublicKey, 'Invalid X25519 public key.'),
    clientVersion: deviceVersionSchema(),
    harnessVersion: deviceVersionSchema(),
  }).strict()
}

const deepseekUserIdSchema = z.string().min(1).max(256)

export const pairingCreateRequestSchema = z.object({
  v: z.literal(1),
  device: pairingDeviceSchema('host'),
  deepseekUserId: deepseekUserIdSchema.optional(),
}).strict()

export const pairingResolveRequestSchema = z.object({
  ticket: z.string().refine(value => decodeCanonicalBase64Url32(value) !== undefined, 'Invalid pairing ticket.'),
}).strict()

export const pairingClaimRequestSchema = z.object({
  scanSecret: z.string().refine(value => decodeCanonicalBase64Url32(value) !== undefined, 'Invalid scan secret.'),
  device: pairingDeviceSchema('client'),
  deepseekUserId: deepseekUserIdSchema.optional(),
}).strict()

export const pairingEmptyRequestSchema = z.object({}).strict()

export const pairingConfirmRequestSchema = z.object({
  submissionId: z.string().min(16).max(128),
  verificationCode: z.string().regex(/^[0-9]{8}$/u),
}).strict()

export type PairingCreateRequest = z.infer<typeof pairingCreateRequestSchema>
export type PairingClaimRequest = z.infer<typeof pairingClaimRequestSchema>

export function normalizePairingDevice(input: {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion?: string | null
  harnessVersion?: string | null
}): PairingDevice {
  return {
    deviceId: input.deviceId,
    name: input.name,
    role: input.role,
    platform: input.platform,
    identityKey: input.identityKey,
    clientVersion: input.clientVersion ?? null,
    harnessVersion: input.harnessVersion ?? null,
  }
}

/** Keep only JSON whitespace around the root object; internal bytes stay untouched. */
export function rootJsonText(rawText: string): string {
  return rawText.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
}

function rawKeyObject(raw: Buffer): ReturnType<typeof createPrivateKey> {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
}

function publicKeyObject(raw: Buffer): ReturnType<typeof createPublicKey> {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

export function generateX25519KeyPair(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
  const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  return {
    privateKey: privateDer.subarray(privateDer.length - 32).toString('base64url'),
    publicKey: publicDer.subarray(publicDer.length - 32).toString('base64url'),
  }
}

function allZero(buffer: Buffer): boolean {
  for (const byte of buffer) if (byte !== 0) return false
  return true
}

function proofKeyFromShared(shared: Buffer, sessionId: string, side: PairingSide): Buffer {
  return Buffer.from(hkdfSync(
    'sha256',
    shared,
    Buffer.from(sessionId, 'utf8'),
    Buffer.from(`dsh-pairing-v1/${side}`, 'utf8'),
    32,
  ))
}

function proofMessage(exactPath: string, rootText: string): string {
  const bodyHash = createHash('sha256').update(rootText, 'utf8').digest('hex')
  return `POST\n${exactPath}\n${bodyHash}`
}

export function pairingProofKey(
  devicePrivateKey: string,
  serverPublicKey: string,
  sessionId: string,
  side: PairingSide,
): Buffer {
  const privateRaw = decodeCanonicalBase64Url32(devicePrivateKey)
  const publicRaw = decodeCanonicalBase64Url32(serverPublicKey)
  if (privateRaw === undefined || publicRaw === undefined) throw new Error('Invalid pairing key.')
  const shared = diffieHellman({ privateKey: rawKeyObject(privateRaw), publicKey: publicKeyObject(publicRaw) })
  try {
    if (allZero(shared)) throw new Error('Invalid pairing key.')
    return proofKeyFromShared(shared, sessionId, side)
  } finally {
    shared.fill(0)
  }
}

export function pairingProof(
  devicePrivateKey: string,
  serverPublicKey: string,
  sessionId: string,
  exactPath: string,
  rootText: string,
  side: PairingSide = 'host',
): string {
  const key = pairingProofKey(devicePrivateKey, serverPublicKey, sessionId, side)
  try {
    return createHmac('sha256', key).update(proofMessage(exactPath, rootText), 'utf8').digest('base64url')
  } finally {
    key.fill(0)
  }
}

export function verifyPairingProof(input: {
  serverPrivateKey: string
  devicePublicKey: string
  sessionId: string
  side: PairingSide
  exactPath: string
  rootText: string
  proof: string
}): boolean {
  try {
    const serverRaw = decodeCanonicalBase64Url32(input.serverPrivateKey)
    if (serverRaw === undefined) return false
    if (!isUsableX25519PublicKey(input.devicePublicKey)) return false
    if (!BASE64URL_32.test(input.proof)) return false
    const proofBytes = Buffer.from(input.proof, 'base64url')
    if (proofBytes.length !== 32 || proofBytes.toString('base64url') !== input.proof) return false
    const deviceRaw = decodeCanonicalBase64Url32(input.devicePublicKey)
    if (deviceRaw === undefined) return false
    const shared = diffieHellman({ privateKey: rawKeyObject(serverRaw), publicKey: publicKeyObject(deviceRaw) })
    try {
      if (allZero(shared)) return false
      const key = proofKeyFromShared(shared, input.sessionId, input.side)
      try {
        const expected = createHmac('sha256', key).update(proofMessage(input.exactPath, input.rootText), 'utf8').digest()
        return expected.length === proofBytes.length && timingSafeEqual(expected, proofBytes)
      } finally {
        key.fill(0)
      }
    } finally {
      shared.fill(0)
    }
  } catch {
    return false
  }
}

export function derivePairingMasterKey(secret: string): Buffer {
  return createHash('sha256').update('ds-harness-remote/pairing-secret/v1\0', 'utf8').update(secret, 'utf8').digest()
}

function memoryDataFile(file: string): boolean {
  return file === '' || file === ':memory:' || file.startsWith('memory:')
}

/**
 * Lazily managed pairing encryption key. The key never enters state.json or
 * logs: either `DSH_SERVER_PAIRING_SECRET` supplies it, or a 0600 `pairing.key`
 * file is created next to the state file on first pairing use.
 */
export class PairingVault {
  private key: Buffer | undefined

  constructor(private readonly dataFile: string, private readonly explicitSecret?: string) {}

  hasPersistentKeyFile(): boolean {
    if (memoryDataFile(this.dataFile)) return false
    return existsSync(this.keyPath())
  }

  private keyPath(): string {
    return join(dirname(this.dataFile), 'pairing.key')
  }

  private loadKey(): Buffer {
    if (this.key !== undefined) return this.key
    if (this.explicitSecret !== undefined && this.explicitSecret.length > 0) {
      this.key = derivePairingMasterKey(this.explicitSecret)
      return this.key
    }
    if (memoryDataFile(this.dataFile)) {
      this.key = randomBytes(32)
      return this.key
    }
    const path = this.keyPath()
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8').trim()
      const bytes = decodeCanonicalBase64Url32(text)
      if (bytes === undefined) throw new Error('Invalid pairing key file.')
      this.key = bytes
      return bytes
    }
    const bytes = randomBytes(32)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, bytes.toString('base64url'), { mode: 0o600 })
    renameSync(tmp, path)
    this.key = bytes
    return bytes
  }

  encrypt(plaintext: string, aad: string): string {
    const key = this.loadKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([iv, tag, ciphertext]).toString('base64url')
  }

  decrypt(encoded: string, aad: string): string {
    const key = this.loadKey()
    const bytes = Buffer.from(encoded, 'base64url')
    if (bytes.length < 28) throw new Error('Invalid encrypted pairing material.')
    const iv = bytes.subarray(0, 12)
    const tag = bytes.subarray(12, 28)
    const ciphertext = bytes.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }

  /** Purpose-isolated HMAC-SHA256 derived from the pairing master key. */
  hmac(purpose: string, value: string): string {
    const master = this.loadKey()
    const subkey = createHmac('sha256', master).update(`dsh-pairing-v1/${purpose}`, 'utf8').digest()
    try {
      return createHmac('sha256', subkey).update(value, 'utf8').digest('hex')
    } finally {
      subkey.fill(0)
    }
  }
}
