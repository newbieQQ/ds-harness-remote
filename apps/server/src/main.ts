import { resolve } from 'node:path'
import {
  createRemoteServer,
  parseHelloTimeout,
  parseHeartbeatInterval,
  parseHeartbeatDisconnect,
  parseForceTerminateGrace,
  parseMaxFramesPerSec,
} from './server.js'
import { parseLogLevel } from './logger.js'
import { parseIceConfig } from './ice.js'
import { parseWebrtcFallbackTimeoutMs } from './config.js'
import { parseTunnelConfigFromEnv } from './tunnel.js'
import { parseOpenTunnelConfigFromEnv } from './opentunnel.js'

const port = Number(process.env.DSH_SERVER_PORT ?? '8080')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DSH_SERVER_PORT.')

const host = process.env.DSH_SERVER_HOST ?? '127.0.0.1'
const publicUrl = process.env.DSH_SERVER_PUBLIC_URL ?? `http://localhost:${port}`
const heartbeatIntervalMs = parseHeartbeatInterval(process.env.DSH_SERVER_HEARTBEAT_INTERVAL_MS)
const heartbeatDisconnectMs = parseHeartbeatDisconnect(process.env.DSH_SERVER_HEARTBEAT_DISCONNECT_MS, heartbeatIntervalMs)
const helloTimeoutMs = parseHelloTimeout(process.env.DSH_SERVER_HELLO_TIMEOUT_MS)
const forceTerminateGraceMs = parseForceTerminateGrace(process.env.DSH_SERVER_FORCE_TERMINATE_GRACE_MS)
const maxFramesPerSec = parseMaxFramesPerSec(process.env.DSH_SERVER_MAX_FRAMES_PER_SEC)
const logLevel = parseLogLevel(process.env.DSH_SERVER_LOG_LEVEL)

let tunnel: ReturnType<typeof parseTunnelConfigFromEnv>
let openTunnel: ReturnType<typeof parseOpenTunnelConfigFromEnv>
try {
  tunnel = parseTunnelConfigFromEnv(process.env, { publicUrl, defaultBindHost: host })
  openTunnel = parseOpenTunnelConfigFromEnv(process.env, {
    publicUrl,
    ...(tunnel?.opencodeHost ? { opencodeHost: tunnel.opencodeHost } : {}),
  })
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid tunnel configuration.')
  process.exit(1)
}

const app = createRemoteServer({
  account: process.env.DSH_SERVER_ACCOUNT ?? '',
  password: process.env.DSH_SERVER_PASSWORD ?? '',
  publicUrl,
  dataFile: resolve(process.env.DSH_SERVER_DATA_FILE ?? 'data/state.json'),
  ...(process.env.DSH_SERVER_PAIRING_SECRET ? { pairingSecret: process.env.DSH_SERVER_PAIRING_SECRET } : {}),
  trustedProxyIps: (process.env.DSH_SERVER_TRUSTED_PROXY_IPS ?? '').split(',').map(value => value.trim()).filter(Boolean),
  helloTimeoutMs,
  webrtcFallbackTimeoutMs: parseWebrtcFallbackTimeoutMs(process.env.DSH_SERVER_WEBRTC_FALLBACK_TIMEOUT_MS),
  heartbeatIntervalMs,
  heartbeatDisconnectMs,
  forceTerminateGraceMs,
  maxFramesPerSec,
  logLevel,
  ice: parseIceConfig(process.env),
  p2p: { enabled: process.env.DSH_SERVER_P2P_ENABLED === '1' },
  attentionWebhookUrl: process.env.DSH_SERVER_ATTENTION_WEBHOOK_URL,
  ...(tunnel ? { tunnel } : {}),
  ...(openTunnel ? { opentunnel: openTunnel } : {}),
})

let tunnelListening = true
try {
  await app.tunnel?.listen()
} catch (error) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  console.error(`Remote Server tunnel listener could not start${code ? ` (${code})` : ''}. Check DSH_SERVER_OPENCODE_PORT and DSH_SERVER_OPENCODE_BIND_HOST.`)
  tunnelListening = false
  process.exitCode = 1
  await app.close().catch(() => undefined)
}
if (tunnelListening) {
  app.server.listen(port, host, () => console.info(`Remote Server listening on port ${port}`))
  app.server.on('error', () => {
    console.error('Remote Server could not listen. Check address and port.')
    process.exitCode = 1
    void app.close().catch(() => undefined)
  })
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    if (stopping) return
    stopping = true
    void app.close().then(() => { process.exitCode = 0 }, () => { process.exitCode = 1 })
  })
}
