import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertDialog } from '@astryxdesign/core/AlertDialog'
import { Banner } from '@astryxdesign/core/Banner'
import { Button } from '@astryxdesign/core/Button'
import { Code } from '@astryxdesign/core/Code'
import { EmptyState } from '@astryxdesign/core/EmptyState'
import { Heading } from '@astryxdesign/core/Heading'
import { IconButton } from '@astryxdesign/core/IconButton'
import { Skeleton } from '@astryxdesign/core/Skeleton'
import { Spinner } from '@astryxdesign/core/Spinner'
import { StatusDot } from '@astryxdesign/core/StatusDot'
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table'
import { Text } from '@astryxdesign/core/Text'
import { TextInput } from '@astryxdesign/core/TextInput'
import { useToast } from '@astryxdesign/core/Toast'
import { Check, Copy, Laptop, LogOut, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { api, RequestError, type Device, type DeviceList, type Tunnel, type TunnelList } from './api'
import { copyText } from './clipboard'
import { SiteFooter } from './SiteFooter'
import { TopBar } from './TopBar'

type DeviceRow = Device & Record<string, unknown>
type CopyStatus = 'idle' | 'copied' | 'error'

const PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  android: 'Android',
}

const TUNNEL_LABELS: Record<string, string> = {
  opencode: 'OpenCode',
}

export function DevicesPage({ account, onSignedOut }: { account: string; onSignedOut: () => void }) {
  const [result, setResult] = useState<DeviceList>()
  const [tunnels, setTunnels] = useState<Tunnel[]>([])
  const [loading, setLoading] = useState(true)
  const [loggingOut, setLoggingOut] = useState(false)
  const [error, setError] = useState('')
  const [updated, setUpdated] = useState('')
  const [renaming, setRenaming] = useState<Device>()
  const [newName, setNewName] = useState('')
  const [renameError, setRenameError] = useState('')
  const [savingName, setSavingName] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<Device>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [copyState, setCopyState] = useState<CopyStatus>('idle')
  const [tunnelCopy, setTunnelCopy] = useState<{ service: string; status: CopyStatus }>()
  const copyTimer = useRef<number | undefined>(undefined)
  const tunnelCopyTimer = useRef<number | undefined>(undefined)
  const toast = useToast()

  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    if (tunnelCopyTimer.current !== undefined) window.clearTimeout(tunnelCopyTimer.current)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [data, tunnelData] = await Promise.all([
        api<DeviceList>('/account/devices'),
        api<TunnelList>('/account/tunnels'),
      ])
      setResult(data)
      setTunnels(tunnelData.items)
      setUpdated(new Date().toLocaleTimeString('zh-CN'))
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) onSignedOut()
      else setError(err instanceof Error ? err.message : '加载失败，请重试。')
    } finally {
      setLoading(false)
    }
  }, [onSignedOut])

  useEffect(() => {
    void load()
  }, [load])

  async function copyServerUrl() {
    if (!result?.serverUrl) return
    const ok = await copyText(result.serverUrl)
    setCopyState(ok ? 'copied' : 'error')
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 2000)
  }

  async function copyTunnelUrl(tunnel: Tunnel) {
    if (!tunnel.publicUrl) return
    const ok = await copyText(tunnel.publicUrl)
    setTunnelCopy({ service: tunnel.service, status: ok ? 'copied' : 'error' })
    if (tunnelCopyTimer.current !== undefined) window.clearTimeout(tunnelCopyTimer.current)
    tunnelCopyTimer.current = window.setTimeout(() => setTunnelCopy(undefined), 2000)
  }

  function startRename(device: Device) {
    if (savingName || renaming) return
    setRenaming(device)
    setNewName(device.name)
    setRenameError('')
  }

  function cancelRename() {
    if (savingName) return
    setRenaming(undefined)
    setNewName('')
    setRenameError('')
  }

  async function submitRename() {
    if (!renaming || savingName) return
    const name = newName.trim()
    if (!name) {
      setRenameError('设备名称不能为空')
      return
    }
    setSavingName(true)
    setRenameError('')
    try {
      await api(`/devices/${encodeURIComponent(renaming.deviceId)}/name`, { name })
      setRenaming(undefined)
      setNewName('')
      toast({ body: '设备名称已更新', type: 'info', uniqueID: 'devices-feedback' })
      await load()
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) {
        onSignedOut()
        return
      }
      setRenameError(err instanceof Error ? err.message : '改名失败，请重试。')
    } finally {
      setSavingName(false)
    }
  }

  function askDelete(device: Device) {
    if (deleting) return
    setPendingDelete(device)
    setDeleteError('')
  }

  function handleDialogOpenChange(isOpen: boolean) {
    if (isOpen || deleting) return
    setPendingDelete(undefined)
    setDeleteError('')
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) return
    const target = pendingDelete
    setDeleting(true)
    setDeleteError('')
    try {
      await api(`/account/devices/${encodeURIComponent(target.deviceId)}`, undefined, 'DELETE')
      if (renaming?.deviceId === target.deviceId) {
        setRenaming(undefined)
        setNewName('')
        setRenameError('')
      }
      setPendingDelete(undefined)
      setDeleteError('')
      toast({ body: `已删除设备「${target.name}」`, type: 'info', uniqueID: 'devices-feedback' })
      await load()
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) {
        setPendingDelete(undefined)
        onSignedOut()
        return
      }
      setDeleteError(err instanceof Error ? err.message : '删除失败，请重试。')
    } finally {
      setDeleting(false)
    }
  }

  async function logout() {
    if (loggingOut) return
    setLoggingOut(true)
    setError('')
    try {
      await api('/auth/logout', {})
      onSignedOut()
    } catch (err) {
      setError(err instanceof Error ? err.message : '退出失败，请重试。')
    } finally {
      setLoggingOut(false)
    }
  }

  const devices = [...(result?.items ?? [])].sort((a, b) => Number(b.online) - Number(a.online))
  const onlineCount = devices.filter((device) => device.online).length
  const visibleTunnels = tunnels.filter((tunnel) => tunnel.enabled || tunnel.online)

  const columns: TableColumn<DeviceRow>[] = [
    {
      key: 'name',
      header: '设备名称',
      width: proportional(1.5, { minWidth: 260 }),
      renderCell: (device) => (renaming?.deviceId === device.deviceId ? (
        <div className="rename-cell">
          <TextInput
            label="设备名称"
            isLabelHidden
            value={newName}
            onChange={(value) => {
              setNewName(value.slice(0, 80))
              if (renameError) setRenameError('')
            }}
            size="sm"
            hasAutoFocus
            isDisabled={savingName}
            containerClassName="rename-input"
            status={renameError ? { type: 'error', message: renameError } : undefined}
            onEnter={() => void submitRename()}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                cancelRename()
              }
            }}
          />
          <div className="rename-actions">
            <Button
              label="保存"
              variant="primary"
              size="sm"
              isLoading={savingName}
              onClick={() => void submitRename()}
            />
            <Button
              label="取消"
              variant="ghost"
              size="sm"
              isDisabled={savingName}
              onClick={cancelRename}
            />
          </div>
        </div>
      ) : (
        <span className="device-name-cell">
          <Text type="body" weight="semibold" className="device-name">{device.name}</Text>
          <IconButton
            label={`修改设备名称：${device.name}`}
            icon={<Pencil size={15} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
            variant="ghost"
            size="sm"
            tooltip="修改设备名称"
            isDisabled={Boolean(renaming)}
            onClick={() => startRename(device)}
          />
        </span>
      )),
    },
    {
      key: 'online',
      header: '状态',
      width: pixel(92),
      renderCell: (device) => (
        <span className="status-cell">
          <StatusDot
            variant={device.online ? 'success' : 'neutral'}
            label={device.online ? '在线' : '离线'}
          />
          <Text type="body" className="status-text">{device.online ? '在线' : '离线'}</Text>
        </span>
      ),
    },
    {
      key: 'role',
      header: '角色',
      width: pixel(86),
      renderCell: (device) => (device.role === 'host' ? 'Host' : '客户端'),
    },
    {
      key: 'platform',
      header: '系统',
      width: pixel(100),
      renderCell: (device) => PLATFORM_LABELS[device.platform] ?? device.platform,
    },
    {
      key: 'clientVersion',
      header: '插件版本',
      width: pixel(108),
      renderCell: (device) => device.clientVersion || '-',
    },
    {
      key: 'harnessVersion',
      header: 'Harness 版本',
      width: pixel(120),
      renderCell: (device) => device.harnessVersion || '-',
    },
    {
      key: 'actions',
      header: '操作',
      width: pixel(72),
      align: 'end',
      resizable: false,
      renderCell: (device) => (
        <span className="device-actions">
          <IconButton
            label={`删除设备：${device.name}`}
            icon={<Trash2 size={15} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
            variant="ghost"
            size="sm"
            tooltip="删除设备"
            onClick={() => askDelete(device)}
          />
        </span>
      ),
    },
  ]

  const rows = devices as DeviceRow[]
  const dialogOpen = Boolean(pendingDelete)
  const dialogDescription = deleteError
    ? `删除失败：${deleteError}`
    : `删除后「${pendingDelete?.name ?? ''}」需要重新登录才能再次连接，确定删除？`

  return (
    <div className="app-shell">
      <TopBar />
      <main className="app-main devices-main" id="main-content">
        <div className="devices-page">
          <header className="devices-header">
            <div className="devices-heading">
              <Heading level={1} className="devices-title">我的设备</Heading>
              <div className="devices-summary">
                <span className="summary-item">{account}</span>
                <span className="summary-divider" aria-hidden="true" />
                <span className="summary-item">
                  {result
                    ? `${onlineCount} / ${devices.length} 台在线`
                    : loading ? '正在加载设备…' : '设备状态暂不可用'}
                </span>
                {updated && (
                  <>
                    <span className="summary-divider" aria-hidden="true" />
                    <span className="summary-item">更新于 {updated}</span>
                  </>
                )}
              </div>
            </div>
            <div className="devices-actions">
              <Button
                label="刷新"
                variant="secondary"
                size="md"
                icon={<RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                isLoading={loading}
                onClick={() => void load()}
              />
              <Button
                label="退出登录"
                variant="ghost"
                size="md"
                icon={<LogOut size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                isLoading={loggingOut}
                onClick={() => void logout()}
              />
            </div>
          </header>

          {error && (
            <Banner
              className="devices-error"
              status="error"
              title={error}
              collapsible={false}
              container="card"
              role="alert"
            />
          )}

          <section className="address-panel" aria-label="服务地址">
            <div className="address-copy">
              <Text type="body" weight="semibold" className="address-label">服务地址</Text>
              <Text type="body" color="secondary" className="address-hint">Host 和客户端都使用这个地址连接。</Text>
            </div>
            <div className="address-value-row">
              {result?.serverUrl ? (
                <>
                  <Code className="address-value">{result.serverUrl}</Code>
                  <span
                    className="copy-feedback"
                    data-state={copyState}
                    role="status"
                    aria-live="polite"
                  >
                    {copyState === 'copied' ? '已复制' : copyState === 'error' ? '复制失败' : ''}
                  </span>
                  <IconButton
                    label={copyState === 'copied' ? '服务地址已复制' : '复制服务地址'}
                    icon={copyState === 'copied'
                      ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
                      : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                    variant="ghost"
                    size="sm"
                    tooltip={copyState === 'copied' ? '已复制' : '复制服务地址'}
                    onClick={() => void copyServerUrl()}
                  />
                </>
              ) : loading ? (
                <Skeleton width={220} height={20} radius={1} />
              ) : (
                <Text type="body" color="secondary">暂无服务地址</Text>
              )}
            </div>
          </section>

          {visibleTunnels.length > 0 && (
            <section className="tunnel-panel" aria-label="远程隧道">
              <div className="tunnel-head">
                <Text type="body" weight="semibold" className="tunnel-title">远程隧道</Text>
                <Text type="body" color="secondary" className="tunnel-hint">在 OpenCode 官方手机端「新建服务器」中填写下方地址。</Text>
              </div>
              <div className="tunnel-list">
                {visibleTunnels.map((tunnel) => {
                  const copyStatus = tunnelCopy?.service === tunnel.service ? tunnelCopy.status : 'idle'
                  return (
                    <div className="tunnel-item" key={tunnel.service}>
                      <div className="tunnel-status-line">
                        <Text type="body" weight="semibold" className="tunnel-service">
                          {TUNNEL_LABELS[tunnel.service] ?? tunnel.service}
                        </Text>
                        <StatusDot
                          variant={tunnel.online ? 'success' : 'neutral'}
                          label={tunnel.online ? '在线' : '离线'}
                        />
                        <Text type="body" color="secondary" className="tunnel-state">
                          {tunnel.online ? '在线' : '离线'}
                        </Text>
                        {tunnel.online && tunnel.agentName && (
                          <Text type="body" color="secondary" className="tunnel-agent">
                            电脑：{tunnel.agentName}
                          </Text>
                        )}
                      </div>
                      {tunnel.publicUrl ? (
                        <div className="tunnel-url-row">
                          <Code className="tunnel-url">{tunnel.publicUrl}</Code>
                          <span
                            className="copy-feedback"
                            data-state={copyStatus}
                            role="status"
                            aria-live="polite"
                          >
                            {copyStatus === 'copied' ? '已复制' : copyStatus === 'error' ? '复制失败' : ''}
                          </span>
                          <IconButton
                            label={copyStatus === 'copied' ? '服务器地址已复制' : `复制 ${TUNNEL_LABELS[tunnel.service] ?? tunnel.service} 服务器地址`}
                            icon={copyStatus === 'copied'
                              ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
                              : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                            variant="ghost"
                            size="sm"
                            tooltip={copyStatus === 'copied' ? '已复制' : '复制服务器地址'}
                            onClick={() => void copyTunnelUrl(tunnel)}
                          />
                        </div>
                      ) : (
                        <Text type="body" color="secondary" className="tunnel-note">
                          等待电脑端隧道客户端连接。
                        </Text>
                      )}
                      {tunnel.proxyHeaderRequired && (
                        <Text type="body" color="secondary" className="tunnel-note">
                          代理密钥保护已开启：在手机端「+ 添加请求头」中添加 {tunnel.proxyHeaderName ?? 'X-DSH-Proxy-Key'}（值见服务端配置）。
                        </Text>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          <section className="devices-list-section" aria-labelledby="devices-list-title">
            <div className="devices-list-head">
              <Heading level={2} id="devices-list-title" className="devices-list-title">设备列表</Heading>
            </div>
            {loading && !result ? (
              <div className="devices-state">
                <Spinner size="md" label="正在加载设备…" />
              </div>
            ) : !result ? null : devices.length === 0 ? (
              <div className="devices-state">
                <EmptyState
                  icon={<Laptop size={28} strokeWidth={1.5} aria-hidden="true" focusable="false" />}
                  title="暂无设备"
                  description="在已安装 Remote 插件的 Host 或客户端登录后，设备会出现在这里。"
                  headingLevel={3}
                />
              </div>
            ) : (
              <div className="devices-table-surface">
                <Table<DeviceRow>
                  data={rows}
                  columns={columns}
                  idKey="deviceId"
                  density="compact"
                  dividers="rows"
                  hasHover
                  verticalAlign="middle"
                  aria-label="设备列表"
                  aria-busy={loading}
                />
              </div>
            )}
          </section>
        </div>
      </main>
      <SiteFooter />
      <AlertDialog
        isOpen={dialogOpen}
        onOpenChange={handleDialogOpenChange}
        title="删除设备"
        description={dialogDescription}
        actionLabel="删除"
        cancelLabel="取消"
        actionVariant="destructive"
        isActionLoading={deleting}
        onAction={() => void confirmDelete()}
      />
    </div>
  )
}
