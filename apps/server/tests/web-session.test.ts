import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRemoteServer } from '../src/server.js'

const account = 'owner@example.com'
const pass = 'correct-horse-battery-staple'
const otherPass = 'another-long-battery-staple'
const DAY_MS = 86400_000

let dir: string
let running: ReturnType<typeof createRemoteServer>[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-web-session-'))
  running = []
})

afterEach(async () => {
  for (const app of running.splice(0)) await app.close().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})

async function start(options: { account?: string; pass?: string; dataFile?: string } = {}) {
  const app = createRemoteServer({
    account: options.account ?? account,
    password: options.pass ?? pass,
    dataFile: options.dataFile ?? join(dir, 'state.json'),
    publicUrl: 'http://localhost:8080',
  })
  running.push(app)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  return { app, base }
}

async function stop(app: ReturnType<typeof createRemoteServer>) {
  running = running.filter(entry => entry !== app)
  await app.close()
}

async function post(base: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, data: await response.json() as any, headers: response.headers }
}

async function get(base: string, path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/v1${path}`, { headers })
  return { status: response.status, data: await response.json() as any, headers: response.headers }
}

function cookieFrom(headers: Headers): string {
  const setCookie = headers.get('set-cookie') ?? ''
  const value = /dsh_session=([A-Za-z0-9_-]+)/.exec(setCookie)?.[1]
  if (!value) throw new Error('missing dsh_session cookie')
  return `dsh_session=${value}`
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

describe('remembered web sessions', () => {
  it('issues a 30 day cookie and expiry when rememberDevice is true', async () => {
    const { app, base } = await start()
    const now = Date.now()
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    expect(login.status).toBe(200)
    const setCookie = login.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('Max-Age=2592000')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).toContain('Path=/')
    expect(login.data.expiresAt - now).toBeGreaterThan(30 * DAY_MS - 60_000)
    expect(login.data.expiresAt - now).toBeLessThanOrEqual(30 * DAY_MS + 5_000)
    expect(login.data).toMatchObject({ account, isAdmin: false })
    const cookie = cookieFrom(login.headers)
    expect((await get(base, '/auth/me', { Cookie: cookie })).status).toBe(200)
    await stop(app)
  })

  it('keeps remembered sessions valid across a server restart', async () => {
    const dataFile = join(dir, 'state.json')
    let { app, base } = await start({ dataFile })
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    expect(login.status).toBe(200)
    const cookie = cookieFrom(login.headers)
    await stop(app)

    ;({ app, base } = await start({ dataFile }))
    expect((await get(base, '/auth/me', { Cookie: cookie })).status).toBe(200)
    const devices = await get(base, '/account/devices', { Cookie: cookie })
    expect(devices.status).toBe(200)
    expect(Array.isArray(devices.data.items)).toBe(true)
    await stop(app)
  })

  it('revokes a remembered session on logout before and after restart', async () => {
    const dataFile = join(dir, 'state.json')
    let { app, base } = await start({ dataFile })
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    const cookie = cookieFrom(login.headers)
    expect((await post(base, '/auth/logout', {}, { Cookie: cookie })).status).toBe(200)
    expect((await get(base, '/auth/me', { Cookie: cookie })).status).toBe(401)
    await stop(app)

    ;({ app, base } = await start({ dataFile }))
    const after = await get(base, '/auth/me', { Cookie: cookie })
    expect(after.status).toBe(401)
    expect(after.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
    await stop(app)
  })

  it('keeps the legacy 8 hour in-memory session when rememberDevice is omitted or false', async () => {
    const dataFile = join(dir, 'state.json')
    let { app, base } = await start({ dataFile })
    const now = Date.now()
    const omitted = await post(base, '/auth/login', { email: account, password: pass })
    expect(omitted.status).toBe(200)
    expect(omitted.headers.get('set-cookie')).toContain('Max-Age=28800')
    expect(omitted.data.expiresAt - now).toBeLessThanOrEqual(8 * 3600_000 + 5_000)
    const omittedCookie = cookieFrom(omitted.headers)
    const explicitFalse = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: false })
    expect(explicitFalse.status).toBe(200)
    expect(explicitFalse.headers.get('set-cookie')).toContain('Max-Age=28800')
    const falseCookie = cookieFrom(explicitFalse.headers)
    expect((await get(base, '/auth/me', { Cookie: omittedCookie })).status).toBe(200)
    expect((await get(base, '/auth/me', { Cookie: falseCookie })).status).toBe(200)
    await stop(app)

    ;({ app, base } = await start({ dataFile }))
    expect((await get(base, '/auth/me', { Cookie: omittedCookie })).status).toBe(401)
    expect((await get(base, '/auth/me', { Cookie: falseCookie })).status).toBe(401)
    await stop(app)
  })

  it('loads a legacy state.json that has no webSessions field', async () => {
    const dataFile = join(dir, 'state.json')
    let { app, base } = await start({ dataFile })
    await stop(app)
    const legacy = JSON.parse(readFileSync(dataFile, 'utf8'))
    delete legacy.webSessions
    writeFileSync(dataFile, JSON.stringify(legacy))

    ;({ app, base } = await start({ dataFile }))
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    expect(login.status).toBe(200)
    expect((await get(base, '/auth/me', { Cookie: cookieFrom(login.headers) })).status).toBe(200)
    await stop(app)
  })

  it('clears remembered sessions when the password or account changes', async () => {
    const dataFile = join(dir, 'state.json')
    let { app, base } = await start({ dataFile })
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    const firstCookie = cookieFrom(login.headers)
    await stop(app)

    ;({ app, base } = await start({ dataFile, pass: otherPass }))
    expect((await get(base, '/auth/me', { Cookie: firstCookie })).status).toBe(401)
    const relogin = await post(base, '/auth/login', { email: account, password: otherPass, rememberDevice: true })
    expect(relogin.status).toBe(200)
    const secondCookie = cookieFrom(relogin.headers)
    expect((await get(base, '/auth/me', { Cookie: secondCookie })).status).toBe(200)
    await stop(app)

    ;({ app, base } = await start({ dataFile, pass: otherPass, account: 'other@example.com' }))
    expect((await get(base, '/auth/me', { Cookie: secondCookie })).status).toBe(401)
    await stop(app)
  })

  it('never writes plaintext session tokens to state.json', async () => {
    const dataFile = join(dir, 'state.json')
    const { app, base } = await start({ dataFile })
    const login = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: true })
    expect(login.status).toBe(200)
    const token = login.data.token as string
    const persisted = readFileSync(dataFile, 'utf8')
    expect(persisted).not.toContain(token)
    expect(persisted).toContain(sha256(token))
    const parsed = JSON.parse(persisted)
    expect(Object.keys(parsed.webSessions)).toContain(sha256(token))
    await stop(app)
  })

  it('rejects a non-boolean rememberDevice value with INVALID_MESSAGE', async () => {
    const { app, base } = await start()
    const result = await post(base, '/auth/login', { email: account, password: pass, rememberDevice: 'yes' })
    expect(result.status).toBe(400)
    expect(result.data.error.code).toBe('INVALID_MESSAGE')
    await stop(app)
  })
})
