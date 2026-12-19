export interface Account { account: string }
export interface Device {
  deviceId: string; name: string; role: 'host' | 'client'; platform: string;
  clientVersion: string; harnessVersion?: string; online: boolean; lastSeenAt?: number;
}
export interface DeviceList { items: Device[]; serverUrl: string; transport: string }
export interface Tunnel {
  service: string; enabled: boolean; online: boolean; agentName: string | null;
  connectedAt: number | null; publicUrl: string | null;
  proxyHeaderRequired: boolean; proxyHeaderName: string | null;
}
export interface TunnelList { items: Tunnel[] }
export interface OpenTunnelRegistration {
  open: boolean; expiresAt: number | null; remainingMs: number; remainingUses: number;
  maxRegistrations: number; durationMinutes: number;
}
export interface OpenTunnelStats {
  available: boolean; tunnels?: number; deleted?: number; bridgesAttached?: number;
  tunnelConnections?: number; jobsPending?: number; jobsFailed?: number;
}
export interface OpenTunnelTunnel {
  id: string; hostname: string | null; status: string; createdAt: string | null;
  certExpiresAt: string | null; disabled: boolean; disabledAt: number | null; activeBridges: number;
  name?: string | null; online?: boolean;
}
export interface OpenTunnelStatus {
  enabled: boolean; host: string | null; publicUrl: string | null; configured: boolean;
  adminConfigured: boolean; registration: OpenTunnelRegistration; stats: OpenTunnelStats;
  tunnels: OpenTunnelTunnel[]; activeBridges: number;
}
export class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}
export async function api<T>(path: string, body?: unknown, method?: 'GET' | 'POST' | 'DELETE'): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/v1${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    })
  } catch { throw new RequestError('连接失败，请重试。', 0) }
  const data = await response.json()
  if (!response.ok) {
    const messages: Record<string, string> = { AUTH_INVALID: '账号或密码错误，请重试。', ACCOUNT_AUTH_REQUIRED: '登录已过期，请重新登录。', RATE_LIMITED: '请求频繁，请稍后重试。', DEVICE_NOT_FOUND: '设备不存在，请刷新后重试。', DEVICE_REVOKED: '该设备已被撤销，请重新登录。', OPENTUNNEL_DISABLED: 'OpenTunnel 网关尚未启用。', TUNNEL_DISABLED: '该隧道已禁用。', TUNNEL_REVOKED: '该 OpenCode 设备已永久删除，需重新开放注册后才能再次连接。' }
    throw new RequestError(messages[data.error?.code] ?? '请求失败，请稍后重试。', response.status)
  }
  return data as T
}
