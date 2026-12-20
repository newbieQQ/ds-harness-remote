import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '@ds-harness-remote/crypto'
import { createControlFrame } from '@ds-harness-remote/protocol'
import type { RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig, type Config, type ResolvedConfig } from '../src/config.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'
import type { ControlResult } from '../src/control-result.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import { IdentityStore, type HostIdentity, type TrustedPeer } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import type { HostServerApi } from '../src/server-api.js'
import { HostServerConnection } from '../src/server-connection.js'
import { HostPluginRuntime } from '../src/service.js'
import type { ConnectionController } from '../src/connection-controller.js'

const directories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

function signal(): AbortSignal {
  return new AbortController().signal
}

function register(runtime: PluginControlRuntime) {
  let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
  runtime.register({
    rpc: {
      handle: (channel: string, next: typeof handler) => {
        expect(channel).toBe(CONTROL_RPC_PREFIX)
        handler = next
        return async () => undefined
      },
    },
  } as never)
  if (handler === undefined) throw new Error('control handler was not registered')
  return handler
}

class FakeWebSocket {
  readyState = 0
  sent: string[] = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null

  open(): void { this.readyState = 1; this.onopen?.({}) }
  receive(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }) }
  send(data: string): void { this.sent.push(data) }
  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

function helloAck(connectionSessionId: string) {
  return {
    protocol: 1,
    serverVersion: '0.1.0',
    connectionSessionId,
    heartbeatIntervalMs: 25_000,
    maxControlFrameBytes: 65_536,
    maxRelayFrameBytes: 1_048_576,
  }
}

function helloCapabilities(socket: FakeWebSocket): string[] {
  const frame = JSON.parse(socket.sent[0] ?? '{}') as { type?: string; payload?: { capabilities?: string[] } }
  expect(frame.type).toBe('hello')
  return frame.payload?.capabilities ?? []
}

function fakePeerConnection(overrides: Record<string, unknown> = {}) {
  return {
    connectionState: 'new',
    iceConnectionState: 'new',
    iceGatheringState: 'new',
    setRemoteDescription: vi.fn(async () => undefined),
    createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'answer' })),
    setLocalDescription: vi.fn(async () => undefined),
    getStats: vi.fn(async () => []),
    close: vi.fn(async () => undefined),
    ...overrides,
  }
}

function peerFixture(fill: number): { identity: HostIdentity; peer: TrustedPeer } {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(fill))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(fill + 1))
  return {
    identity: {
      schemaVersion: 1,
      deviceId: `host-${fill}`,
      name: 'Host',
      fingerprint: 'HOST',
      ...hostKeys,
    },
    peer: {
      deviceId: `client-${fill}`,
      name: 'Client',
      platform: 'linux',
      publicKey: clientKeys.publicKey,
      fingerprint: 'CLIENT',
      trustedAt: 1,
      membershipId: 'member',
    },
  }
}

describe('settings.forceRelay.set', () => {
  it('validates strict single-field boolean payloads, persists, notifies the Host, and returns the settings view', async () => {
    let stored: Config = {}
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(stored),
      replace: async section => { stored = structuredClone(section as Config) },
    }
    const setForceRelay = vi.fn()
    const control = new PluginControlRuntime(
      resolveConfig(stored),
      'unused-directory',
      settings,
      undefined,
      { setForceRelay } as never,
    )
    const handler = register(control)
    const abort = { signal: signal() }
    const invalidPayloads: unknown[] = [
      { enabled: 'yes' },
      { enabled: 1 },
      { enabled: true, extra: 1 },
      { extra: true },
      {},
      null,
      [],
    ]
    for (const payload of invalidPayloads) {
      await expect(handler('settings.forceRelay.set', payload, abort.signal)).resolves.toMatchObject({ ok: false })
    }
    expect(setForceRelay).not.toHaveBeenCalled()
    expect(stored.forceRelay ?? false).toBe(false)

    const enabled = await handler('settings.forceRelay.set', { enabled: true }, abort.signal) as {
      ok: boolean
      value: { config: { forceRelay?: boolean } }
    }
    expect(enabled).toMatchObject({ ok: true, value: { config: { forceRelay: true } } })
    expect(setForceRelay).toHaveBeenCalledTimes(1)
    expect(setForceRelay).toHaveBeenLastCalledWith(true)
    expect(stored.forceRelay).toBe(true)
    expect(resolveConfig(stored).forceRelay).toBe(true)

    const disabled = await handler('settings.forceRelay.set', { enabled: false }, abort.signal) as {
      ok: boolean
      value: { config: { forceRelay?: boolean } }
    }
    expect(disabled).toMatchObject({ ok: true, value: { config: { forceRelay: false } } })
    expect(setForceRelay).toHaveBeenLastCalledWith(false)
    expect(stored.forceRelay).toBe(false)
  })

  it('serializes concurrent force-relay and data-saving writes without losing either field', async () => {
    let stored: Config = {}
    let active = 0
    let maxActive = 0
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(stored),
      replace: async section => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 20))
        stored = structuredClone(section as Config)
        active -= 1
      },
    }
    const forceRelays: boolean[] = []
    const dataSavingModes: string[] = []
    const control = new PluginControlRuntime(
      resolveConfig(stored),
      'unused-directory',
      settings,
      undefined,
      {
        setForceRelay: (enabled: boolean) => { forceRelays.push(enabled) },
        setDataSavingMode: (mode: string) => { dataSavingModes.push(mode) },
      } as never,
    )
    const handler = register(control)
    const abort = { signal: signal() }
    const responses = await Promise.all([
      handler('settings.forceRelay.set', { enabled: true }, abort.signal),
      handler('settings.dataSaving.set', { mode: 'pro' }, abort.signal),
      handler('settings.forceRelay.set', { enabled: false }, abort.signal),
    ]) as Array<{ ok: boolean; value: { config: { forceRelay?: boolean; dataSavingMode?: string } } }>
    expect(maxActive).toBe(1)
    expect(forceRelays).toEqual([true, false])
    expect(dataSavingModes).toEqual(['pro'])
    expect(stored.forceRelay).toBe(false)
    expect(stored.dataSavingMode).toBe('pro')
    expect(responses.map(response => response.value.config.forceRelay)).toEqual([true, true, false])
    expect(responses[1]!.value.config.dataSavingMode).toBe('pro')
  })

  it('serializes force relay, development, appearance, and notifications writes without losing fields', async () => {
    let stored: Config = {}
    let active = 0
    let maxActive = 0
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(stored),
      replace: async section => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        stored = structuredClone(section as Config)
        active -= 1
      },
    }
    const setForceRelay = vi.fn()
    const control = new PluginControlRuntime(
      resolveConfig(stored),
      'unused-directory',
      settings,
      undefined,
      { setForceRelay } as never,
    )
    const handler = register(control)
    const abort = { signal: signal() }
    const responses = await Promise.all([
      handler('settings.forceRelay.set', { enabled: false }, abort.signal),
      handler('settings.development.set', { debugLogging: true }, abort.signal),
      handler('settings.appearance.set', { sidebarEntry: 'compact' }, abort.signal),
      handler('settings.forceRelay.set', { enabled: true }, abort.signal),
      handler('settings.notifications.set', { enabled: false }, abort.signal),
      handler('settings.forceRelay.set', { enabled: false }, abort.signal),
    ]) as Array<{ ok: boolean; value: { config: { forceRelay?: boolean; dataSavingMode?: string; logLevel?: string; sidebar?: { entry?: string }; notifications?: { enabled?: boolean } } } }>
    expect(responses.every(response => response.ok)).toBe(true)
    expect(maxActive).toBe(1)
    expect(setForceRelay.mock.calls.map(call => call[0])).toEqual([false, true, false])
    expect(stored.forceRelay).toBe(false)
    expect(stored.logLevel).toBe('debug')
    expect(stored.sidebar?.entry).toBe('compact')
    expect(stored.notifications?.enabled).toBe(false)
    expect(resolveConfig(stored)).toMatchObject({
      forceRelay: false,
      logLevel: 'debug',
      sidebar: { entry: 'compact' },
      notifications: { enabled: false },
    })
  })
})

describe('HostPluginRuntime.setForceRelay', () => {
  it('updates the live flag, reconnects only when the value changes, and keeps the RTC provider injected', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-force-relay-runtime-'))
    directories.push(directory)
    const config = resolveConfig({
      serverUrl: 'https://dsh.r2049.cn',
      forceRelay: false,
      reconnect: false,
    })
    const runtime = new HostPluginRuntime(config, new IdentityStore({ directory, role: 'host' }), logger())
    const reconnect = vi.fn()
    try {
      const reconnectHost = vi.spyOn(runtime, 'reconnectHost')
      ;(runtime as unknown as { serverConnection: { reconnect: () => void; stop: () => Promise<void> } }).serverConnection = {
        reconnect,
        stop: async () => undefined,
      }
      runtime.setForceRelay(false)
      expect(reconnectHost).not.toHaveBeenCalled()
      expect(reconnect).not.toHaveBeenCalled()

      runtime.setForceRelay(true)
      expect(config.forceRelay).toBe(true)
      expect(reconnectHost).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledTimes(1)

      runtime.setForceRelay(true)
      expect(reconnectHost).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledTimes(1)

      runtime.setForceRelay(false)
      expect(config.forceRelay).toBe(false)
      expect(reconnectHost).toHaveBeenCalledTimes(2)
      expect(reconnect).toHaveBeenCalledTimes(2)

      runtime.setForceRelay(false)
      expect(reconnectHost).toHaveBeenCalledTimes(2)

      const forcedConfig = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: true, reconnect: false })
      const identity: HostIdentity = {
        schemaVersion: 1,
        deviceId: 'host-force-relay',
        name: 'Host',
        fingerprint: 'HOST',
        ...generateKeyPair(new Uint8Array(32).fill(61)),
      }
      const connection = (runtime as unknown as {
        config: ResolvedConfig
        createServerConnection(identity: HostIdentity): HostServerConnection
      })
      connection.config = forcedConfig
      const serverConnection = connection.createServerConnection(identity) as unknown as {
        rtcFactoryProvider?: unknown
      }
      expect(typeof serverConnection.rtcFactoryProvider).toBe('function')
    } finally {
      await runtime.close()
    }
  })
})

describe('HostServerConnection forceRelay dynamic behavior', () => {
  it('offers relay-only capabilities initially and restores WebRTC capabilities after runtime disable', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: true, reconnect: { initialDelayMs: 100, maxDelayMs: 1000, jitter: 0 } })
    const identity: HostIdentity = {
      schemaVersion: 1,
      deviceId: 'host-1',
      name: 'Host',
      fingerprint: 'HOST',
      ...generateKeyPair(new Uint8Array(32).fill(62)),
    }
    const sockets: FakeWebSocket[] = []
    const createWebSocket = vi.fn(() => {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => undefined,
      discoverHostGateway: async () => undefined,
      authenticate: async () => ({ accessToken: 'test-token' }),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      cfg,
      identity,
      {} as IdentityStore,
      api,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      createWebSocket as never,
      async () => ({ create: () => ({}) }) as unknown as RtcPeerConnectionFactory,
    )
    try {
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const first = sockets[0]!
      first.open()
      const relayOnly = helloCapabilities(first)
      expect(relayOnly).toContain('transport.relay')
      expect(relayOnly).toContain('transport.relay.attach')
      expect(relayOnly).not.toContain('transport.lan')
      expect(relayOnly).not.toContain('transport.p2p')
      expect(relayOnly).not.toContain('transport.turn')
      first.receive(createControlFrame('hello.ack', {
        ...helloAck('control-relay-only'),
        capabilities: ['transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))

      cfg.forceRelay = false
      server.reconnect()
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      const second = sockets[1]!
      second.open()
      const withWebRtc = helloCapabilities(second)
      expect(withWebRtc).toContain('transport.relay')
      expect(withWebRtc).toContain('transport.relay.attach')
      expect(withWebRtc).toContain('transport.lan')
      expect(withWebRtc).toContain('transport.p2p')
      expect(withWebRtc).toContain('transport.turn')
    } finally {
      await server.stop()
    }
  })

  it('ignores WebRTC offers while forceRelay is enabled and handles them after runtime disable', async () => {
    vi.useFakeTimers()
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: true, reconnect: false })
    const hostKeys = generateKeyPair(new Uint8Array(32).fill(63))
    const clientKeys = generateKeyPair(new Uint8Array(32).fill(64))
    const identity: HostIdentity = {
      schemaVersion: 1,
      deviceId: 'host-offer',
      name: 'Host',
      fingerprint: 'HOST',
      ...hostKeys,
    }
    const peer: TrustedPeer = {
      deviceId: 'client-offer',
      name: 'Client',
      platform: 'linux',
      publicKey: clientKeys.publicKey,
      fingerprint: 'CLIENT',
      trustedAt: 1,
      membershipId: 'member',
    }
    const socket = new FakeWebSocket()
    socket.open()
    const pc = {
      connectionState: 'new',
      iceConnectionState: 'new',
      iceGatheringState: 'new',
      setRemoteDescription: vi.fn(async () => undefined),
      createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'answer' })),
      setLocalDescription: vi.fn(async () => undefined),
      getStats: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.fn(async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory)
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      turnCredentials: vi.fn(async () => []),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      api,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      () => socket as never,
      factory,
    )
    const internals = server as unknown as {
      stopped: boolean
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, {
        connectionId: string
        membershipId: string
        peer: TrustedPeer
        preferredTransports: string[]
        transport: string
        noise: { destroy: () => void }
        rtc?: unknown
        channel?: unknown
      }>
      handleSignalOffer(payload: unknown): Promise<void>
    }
    try {
      internals.stopped = false
      internals.socket = socket
      internals.negotiatedCapabilities = ['transport.p2p', 'transport.relay', 'transport.relay.attach']
      const tunnel = {
        connectionId: 'connection-offer',
        membershipId: 'member',
        peer,
        preferredTransports: ['p2p', 'relay'],
        transport: 'negotiating',
        noise: { destroy: vi.fn() },
        rtc: undefined as unknown,
      }
      internals.tunnels.set(tunnel.connectionId, tunnel)
      const offer = { connectionId: tunnel.connectionId, targetDeviceId: identity.deviceId, sdp: 'offer' }

      await internals.handleSignalOffer(offer)
      expect(factory).not.toHaveBeenCalled()
      expect(tunnel.rtc).toBeUndefined()
      expect(socket.sent).toHaveLength(0)

      cfg.forceRelay = false
      await internals.handleSignalOffer(offer)
      await vi.advanceTimersByTimeAsync(0)
      expect(factory).toHaveBeenCalledTimes(1)
      expect(tunnel.rtc).toBeDefined()
      expect(socket.sent.map(frame => JSON.parse(frame))).toContainEqual(expect.objectContaining({ type: 'signal.answer' }))
    } finally {
      internals.stopped = true
      internals.tunnels.clear()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('closes established WebRTC and draining RTC transports when forceRelay reconnects, then offers relay-only', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: false, reconnect: { initialDelayMs: 100, maxDelayMs: 1000, jitter: 0 } })
    const { identity, peer } = peerFixture(65)
    const sockets: FakeWebSocket[] = []
    const createWebSocket = vi.fn(() => {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => undefined,
      discoverHostGateway: async () => undefined,
      authenticate: async () => ({ accessToken: 'test-token' }),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      api,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      createWebSocket as never,
      async () => ({ create: () => fakePeerConnection() }) as unknown as RtcPeerConnectionFactory,
    )
    try {
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const first = sockets[0]!
      first.open()
      expect(helloCapabilities(first)).toContain('transport.p2p')
      first.receive(createControlFrame('hello.ack', {
        ...helloAck('control-webrtc'),
        capabilities: ['transport.p2p', 'transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))

      const rtcClose = vi.fn(async () => undefined)
      const drainingClose = vi.fn(async () => undefined)
      const internals = server as unknown as { tunnels: Map<string, unknown> }
      internals.tunnels.set('connection-webrtc', {
        connectionId: 'connection-webrtc',
        membershipId: 'member',
        peer,
        preferredTransports: ['p2p', 'relay'],
        transport: 'p2p',
        transportMode: 'P2P',
        noise: { destroy: vi.fn() },
        rtc: { close: rtcClose },
        drainingRtcs: new Set([{ close: drainingClose }]),
      })

      // Runtime setForceRelay(true) sets the flag and calls reconnectHost().
      cfg.forceRelay = true
      server.reconnect()
      expect(rtcClose).toHaveBeenCalledTimes(1)
      expect(drainingClose).toHaveBeenCalledTimes(1)

      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      const second = sockets[1]!
      second.open()
      const caps = helloCapabilities(second)
      expect(caps).toContain('transport.relay')
      expect(caps).not.toContain('transport.lan')
      expect(caps).not.toContain('transport.p2p')
      expect(caps).not.toContain('transport.turn')
    } finally {
      await server.stop()
    }
  })

  it('discards a pending WebRTC offer when forceRelay turns on while awaiting the RTC factory', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: false, reconnect: false })
    const { identity, peer } = peerFixture(67)
    const socket = new FakeWebSocket()
    socket.open()
    const pc = fakePeerConnection()
    const createPc = vi.fn(() => pc)
    let resolveFactory!: (factory: RtcPeerConnectionFactory) => void
    const factoryProvider = vi.fn(() => new Promise<RtcPeerConnectionFactory>(resolve => { resolveFactory = resolve }))
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', turnCredentials: vi.fn(async () => []) } as unknown as HostServerApi,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      () => socket as never,
      factoryProvider,
    )
    const internals = server as unknown as {
      stopped: boolean
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, { connectionId: string; membershipId: string; peer: TrustedPeer; preferredTransports: string[]; transport: string; noise: { destroy: () => void }; rtc?: unknown }>
      handleSignalOffer(payload: unknown): Promise<void>
    }
    try {
      internals.stopped = false
      internals.socket = socket
      internals.negotiatedCapabilities = ['transport.p2p', 'transport.relay', 'transport.relay.attach']
      const tunnel = {
        connectionId: 'connection-delayed-factory',
        membershipId: 'member',
        peer,
        preferredTransports: ['p2p', 'relay'],
        transport: 'negotiating',
        noise: { destroy: vi.fn() },
        rtc: undefined as unknown,
      }
      internals.tunnels.set(tunnel.connectionId, tunnel)
      const pending = internals.handleSignalOffer({
        connectionId: tunnel.connectionId,
        targetDeviceId: identity.deviceId,
        sdp: 'offer',
      })
      await vi.waitFor(() => expect(factoryProvider).toHaveBeenCalledTimes(1))
      cfg.forceRelay = true
      resolveFactory({ create: createPc } as unknown as RtcPeerConnectionFactory)
      await pending
      expect(createPc).not.toHaveBeenCalled()
      expect(tunnel.rtc).toBeUndefined()
      expect(pc.close).not.toHaveBeenCalled()
      expect(socket.sent).toHaveLength(0)
    } finally {
      internals.stopped = true
      internals.tunnels.clear()
    }
  })

  it('closes a newly created RTC when forceRelay turns on during async answer negotiation', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: false, reconnect: false })
    const { identity, peer } = peerFixture(69)
    const socket = new FakeWebSocket()
    socket.open()
    let resolveAnswer!: (value: { type: 'answer'; sdp: string }) => void
    const pc = fakePeerConnection({
      createAnswer: vi.fn(() => new Promise(resolve => { resolveAnswer = resolve as (value: { type: 'answer'; sdp: string }) => void })),
    })
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', turnCredentials: vi.fn(async () => []) } as unknown as HostServerApi,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      () => socket as never,
      async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory,
    )
    const internals = server as unknown as {
      stopped: boolean
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, { connectionId: string; membershipId: string; peer: TrustedPeer; preferredTransports: string[]; transport: string; noise: { destroy: () => void }; rtc?: unknown; channel?: unknown }>
      handleSignalOffer(payload: unknown): Promise<void>
    }
    try {
      internals.stopped = false
      internals.socket = socket
      internals.negotiatedCapabilities = ['transport.p2p', 'transport.relay', 'transport.relay.attach']
      const tunnel = {
        connectionId: 'connection-answer-race',
        membershipId: 'member',
        peer,
        preferredTransports: ['p2p', 'relay'],
        transport: 'negotiating',
        noise: { destroy: vi.fn() },
        rtc: undefined as unknown,
      }
      internals.tunnels.set(tunnel.connectionId, tunnel)
      const pending = internals.handleSignalOffer({
        connectionId: tunnel.connectionId,
        targetDeviceId: identity.deviceId,
        sdp: 'offer',
      })
      await vi.waitFor(() => expect(pc.createAnswer).toHaveBeenCalledTimes(1))
      cfg.forceRelay = true
      resolveAnswer({ type: 'answer', sdp: 'answer' })
      await pending
      await vi.waitFor(() => expect(pc.close).toHaveBeenCalled())
      expect(tunnel.rtc).toBeUndefined()
      expect(socket.sent.map(frame => JSON.parse(frame))).not.toContainEqual(expect.objectContaining({ type: 'signal.answer' }))
    } finally {
      internals.stopped = true
      internals.tunnels.clear()
    }
  })

  it('converges rapid false -> true -> false reconnects to the last capability set', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: true, reconnect: { initialDelayMs: 100, maxDelayMs: 1000, jitter: 0 } })
    const { identity, peer } = peerFixture(71)
    const sockets: FakeWebSocket[] = []
    const createWebSocket = vi.fn(() => {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      {
        baseUrl: 'https://dsh.r2049.cn',
        forgetHostGateway: async () => undefined,
        discoverHostGateway: async () => undefined,
        authenticate: async () => ({ accessToken: 'test-token' }),
      } as unknown as HostServerApi,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      createWebSocket as never,
      async () => ({ create: () => fakePeerConnection() }) as unknown as RtcPeerConnectionFactory,
    )
    try {
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const first = sockets[0]!
      first.open()
      expect(helloCapabilities(first)).not.toContain('transport.p2p')
      first.receive(createControlFrame('hello.ack', {
        ...helloAck('control-initial-relay'),
        capabilities: ['transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))

      cfg.forceRelay = false
      server.reconnect()
      cfg.forceRelay = true
      server.reconnect()
      cfg.forceRelay = false
      server.reconnect()

      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(sockets).toHaveLength(2)
      const finalSocket = sockets[1]!
      finalSocket.open()
      const finalCaps = helloCapabilities(finalSocket)
      expect(finalCaps).toContain('transport.lan')
      expect(finalCaps).toContain('transport.p2p')
      expect(finalCaps).toContain('transport.turn')
      finalSocket.receive(createControlFrame('hello.ack', {
        ...helloAck('control-final'),
        capabilities: ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      const negotiated = (server as unknown as { negotiatedCapabilities: string[] }).negotiatedCapabilities
      expect(negotiated).toEqual(expect.arrayContaining(['transport.lan', 'transport.p2p', 'transport.turn']))
    } finally {
      await server.stop()
    }
  })

  it('restores RTC creation and signal.answer for a WebRTC offer after disabling forceRelay and reconnecting', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: true, reconnect: { initialDelayMs: 100, maxDelayMs: 1000, jitter: 0 } })
    const { identity, peer } = peerFixture(73)
    const sockets: FakeWebSocket[] = []
    const createWebSocket = vi.fn(() => {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    const pc = fakePeerConnection()
    const createPc = vi.fn(() => pc)
    const factoryProvider = vi.fn(async () => ({ create: createPc }) as unknown as RtcPeerConnectionFactory)
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => undefined,
      discoverHostGateway: async () => undefined,
      authenticate: async () => ({ accessToken: 'test-token' }),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId,
        name: peer.name,
        role: 'client',
        platform: peer.platform,
        identityKey: peer.publicKey,
        membershipId: peer.membershipId!,
      })),
      turnCredentials: vi.fn(async () => []),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      api,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      createWebSocket as never,
      factoryProvider,
    )
    try {
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      const first = sockets[0]!
      first.open()
      expect(helloCapabilities(first)).not.toContain('transport.p2p')
      first.receive(createControlFrame('hello.ack', {
        ...helloAck('control-relay'),
        capabilities: ['transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))

      cfg.forceRelay = false
      server.reconnect()
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      const second = sockets[1]!
      second.open()
      expect(helloCapabilities(second)).toContain('transport.p2p')
      second.receive(createControlFrame('hello.ack', {
        ...helloAck('control-webrtc-restored'),
        capabilities: ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'transport.relay.attach'],
      }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      second.receive(createControlFrame('connect.incoming', {
        connectionId: 'connection-restored',
        clientDeviceId: peer.deviceId,
        clientIdentityKey: peer.publicKey,
        authorization: 'account',
        preferredTransports: ['p2p', 'relay'],
      }))
      await vi.waitFor(() => expect(second.sent.map(frame => JSON.parse(frame))).toContainEqual(expect.objectContaining({
        type: 'connect.accepted',
        payload: expect.objectContaining({ connectionId: 'connection-restored' }),
      })))
      second.receive(createControlFrame('signal.offer', {
        connectionId: 'connection-restored',
        targetDeviceId: identity.deviceId,
        sdp: 'offer',
      }))
      await vi.waitFor(() => expect(createPc).toHaveBeenCalled())
      await vi.waitFor(() => expect(second.sent.map(frame => JSON.parse(frame))).toContainEqual(expect.objectContaining({
        type: 'signal.answer',
        payload: expect.objectContaining({ connectionId: 'connection-restored' }),
      })))
    } finally {
      await server.stop()
    }
  })

  it('keeps sending signal.answer when transport state leaves negotiating before the async answer resolves, while forceRelay still blocks offers', async () => {
    const cfg = resolveConfig({ serverUrl: 'https://dsh.r2049.cn', forceRelay: false, reconnect: false })
    const { identity, peer } = peerFixture(75)
    const socket = new FakeWebSocket()
    socket.open()
    let resolveAnswer!: (value: { type: 'answer'; sdp: string }) => void
    const pc = fakePeerConnection({
      createAnswer: vi.fn(() => new Promise(resolve => { resolveAnswer = resolve as (value: { type: 'answer'; sdp: string }) => void })),
    })
    const server = new HostServerConnection(
      cfg,
      identity,
      { trustedPeer: () => peer } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', turnCredentials: vi.fn(async () => []) } as unknown as HostServerApi,
      { close: async () => undefined } as unknown as ConnectionController,
      logger(),
      () => socket as never,
      async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory,
    )
    const internals = server as unknown as {
      stopped: boolean
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, {
        connectionId: string
        membershipId: string
        peer: TrustedPeer
        preferredTransports: string[]
        transport: string
        noise: { destroy: () => void }
        rtc?: unknown
        channel?: unknown
      }>
      handleSignalOffer(payload: unknown): Promise<void>
    }
    const tunnel = {
      connectionId: 'connection-transport-switch',
      membershipId: 'member',
      peer,
      preferredTransports: ['p2p', 'lan', 'relay'],
      transport: 'negotiating',
      noise: { destroy: vi.fn() },
      rtc: undefined as unknown,
    }
    try {
      internals.stopped = false
      internals.socket = socket
      internals.negotiatedCapabilities = ['transport.lan', 'transport.p2p', 'transport.relay', 'transport.relay.attach']
      internals.tunnels.set(tunnel.connectionId, tunnel)
      const pending = internals.handleSignalOffer({
        connectionId: tunnel.connectionId,
        targetDeviceId: identity.deviceId,
        sdp: 'offer',
      })
      await vi.waitFor(() => expect(pc.createAnswer).toHaveBeenCalledTimes(1))
      // FakeNativePeerConnection / transport-switch can transition to P2P from
      // setLocalDescription before the asynchronous answer callback runs.
      tunnel.transport = 'p2p'
      resolveAnswer({ type: 'answer', sdp: 'answer' })
      await pending
      await vi.waitFor(() => expect(socket.sent.map(frame => JSON.parse(frame))).toContainEqual(expect.objectContaining({
        type: 'signal.answer',
        payload: expect.objectContaining({ connectionId: 'connection-transport-switch' }),
      })))
      expect(tunnel.rtc).toBeDefined()
      expect(pc.close).not.toHaveBeenCalled()

      cfg.forceRelay = true
      const blocked = {
        connectionId: 'connection-transport-switch-blocked',
        membershipId: 'member',
        peer,
        preferredTransports: ['p2p', 'relay'],
        transport: 'negotiating',
        noise: { destroy: vi.fn() },
        rtc: undefined as unknown,
      }
      internals.tunnels.set(blocked.connectionId, blocked)
      await internals.handleSignalOffer({
        connectionId: blocked.connectionId,
        targetDeviceId: identity.deviceId,
        sdp: 'offer',
      })
      expect(blocked.rtc).toBeUndefined()
      expect(socket.sent.map(frame => JSON.parse(frame)).some(frame =>
        frame.type === 'signal.answer' && frame.payload?.connectionId === blocked.connectionId)).toBe(false)
    } finally {
      internals.stopped = true
      const active = tunnel.rtc as { close?: () => Promise<void> } | undefined
      internals.tunnels.clear()
      await active?.close?.().catch(() => undefined)
    }
  })
})
