#!/usr/bin/env node
import { hostname } from 'node:os'
import { pathToFileURL } from 'node:url'
import { TunnelAgent, type TunnelAgentState, type TunnelAgentStatusDetail } from './tunnel-agent.js'

export interface TunnelCliArgs {
  server?: string
  service: string
  target: string
  secret?: string
  name: string
  help: boolean
}

const USAGE = `Usage: tunnel-cli --server <url> --secret <secret> [options]

Expose a local OpenCode server through the self-hosted Remote Server tunnel.

Options:
  --server <url>      Server base URL: http(s):// or ws(s):// (env DSH_TUNNEL_SERVER)
  --secret <secret>   Shared tunnel secret (env DSH_TUNNEL_SECRET)
  --service <name>    Tunnel service, default: opencode (env DSH_TUNNEL_SERVICE)
  --target <url>      Loopback OpenCode URL, default: http://127.0.0.1:4096 (env DSH_TUNNEL_TARGET)
  --name <label>      Computer name shown in the admin page (env DSH_TUNNEL_NAME)
  -h, --help          Show this help

The --target URL is restricted to http:// on 127.0.0.1, localhost or [::1].
`

function optionValue(args: string[], index: number, inline: string | undefined, flag: string): { value: string; next: number } {
  if (inline !== undefined) {
    if (inline === '') throw new Error(`Missing value for ${flag}.`)
    return { value: inline, next: index }
  }
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`)
  return { value, next: index + 1 }
}

export function parseTunnelCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): TunnelCliArgs {
  const values: { server?: string; service?: string; target?: string; secret?: string; name?: string; help?: boolean } = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') {
      values.help = true
      continue
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`)
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    switch (flag) {
      case '--server': {
        const parsed = optionValue(argv as string[], i, inline, flag)
        values.server = parsed.value
        i = parsed.next
        break
      }
      case '--service': {
        const parsed = optionValue(argv as string[], i, inline, flag)
        values.service = parsed.value
        i = parsed.next
        break
      }
      case '--target': {
        const parsed = optionValue(argv as string[], i, inline, flag)
        values.target = parsed.value
        i = parsed.next
        break
      }
      case '--secret': {
        const parsed = optionValue(argv as string[], i, inline, flag)
        values.secret = parsed.value
        i = parsed.next
        break
      }
      case '--name': {
        const parsed = optionValue(argv as string[], i, inline, flag)
        values.name = parsed.value
        i = parsed.next
        break
      }
      default:
        throw new Error(`Unknown option: ${flag}`)
    }
  }
  return {
    ...(values.server ?? env.DSH_TUNNEL_SERVER ? { server: values.server ?? env.DSH_TUNNEL_SERVER } : {}),
    service: values.service ?? env.DSH_TUNNEL_SERVICE ?? 'opencode',
    target: values.target ?? env.DSH_TUNNEL_TARGET ?? 'http://127.0.0.1:4096',
    ...(values.secret ?? env.DSH_TUNNEL_SECRET ? { secret: values.secret ?? env.DSH_TUNNEL_SECRET } : {}),
    name: values.name ?? env.DSH_TUNNEL_NAME ?? hostname(),
    help: values.help === true,
  }
}

function statusLine(state: TunnelAgentState, detail: TunnelAgentStatusDetail | undefined): string | null {
  switch (state) {
    case 'connecting': return 'Connecting to tunnel server…'
    case 'connected': return `Tunnel connected as ${detail?.service ?? 'opencode'}${detail?.name ? ` (${detail.name})` : ''}.`
    case 'reconnecting': return `Tunnel disconnected (code ${detail?.code ?? 'unknown'}); reconnecting in ${Math.round((detail?.retryInMs ?? 0) / 100) / 10}s.`
    default: return null
  }
}

export async function runTunnelCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  let args: TunnelCliArgs
  try {
    args = parseTunnelCliArgs(argv, env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid arguments.')
    console.error(USAGE)
    return 1
  }
  if (args.help) {
    console.info(USAGE)
    return 0
  }
  if (!args.server) {
    console.error('Missing --server (or DSH_TUNNEL_SERVER).')
    return 1
  }
  if (!args.secret) {
    console.error('Missing --secret (or DSH_TUNNEL_SECRET).')
    return 1
  }
  let agent: TunnelAgent
  try {
    agent = new TunnelAgent({
      serverUrl: args.server,
      secret: args.secret,
      service: args.service,
      target: args.target,
      name: args.name,
      onStatus: (state, detail) => {
        const line = statusLine(state, detail)
        if (line) console.info(line)
      },
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not initialize tunnel agent.')
    return 1
  }
  console.info(`Tunnel target: ${agent.target.display}; service: ${agent.service}; computer: ${agent.name}`)
  const onSignal = () => {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    void agent.stop()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const completion = agent.wait()
  agent.start()
  const result = await completion
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
  await agent.stop()
  if (result.reason === 'auth_failed') {
    console.error(`Tunnel authentication was rejected by the server (close code ${result.code ?? 4001}). Check DSH_TUNNEL_SECRET, the service name and server tunnel configuration; not retrying.`)
    return 1
  }
  if (result.reason === 'replaced') {
    console.error(`Another tunnel agent connected for service "${agent.service}" (close code ${result.code ?? 4003}); stopping this agent.`)
    return 1
  }
  console.info('Tunnel agent stopped.')
  return 0
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (invokedPath !== '' && import.meta.url === invokedPath) {
  void runTunnelCli(process.argv.slice(2))
    .then(code => { process.exitCode = code })
    .catch(() => {
      console.error('Tunnel agent failed unexpectedly.')
      process.exitCode = 1
    })
}
