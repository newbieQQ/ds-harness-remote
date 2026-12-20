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
import { Tab, TabList } from '@astryxdesign/core/TabList'
import { Text } from '@astryxdesign/core/Text'
import { TextInput } from '@astryxdesign/core/TextInput'
import { useToast } from '@astryxdesign/core/Toast'
import { Check, Copy, Laptop, LogOut, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { api, RequestError, type Device, type DeviceList, type OpenTunnelStatus, type Tunnel, type TunnelList } from './api'
import { copyText } from './clipboard'
import { SiteFooter } from './SiteFooter'
import { TopBar } from './TopBar'

interface DeviceRow extends Device {
  [key: string]: unknown
  rowKey: string
  kind: 'device' | 'openTunnel'
  displayName: string
  tunnelId?: string
  tunnelHostname?: string | null
  tunnelDisabled?: boolean
  tunnelCertExpiresAt?: string | null
}

type DevicesTab = 'devices' | 'connect'
type CopyStatus = 'idle' | 'copied' | 'error'
type RenameTarget = { key: string; kind: DeviceRow['kind']; id: string }
type DeleteTarget = { key: string; kind: DeviceRow['kind']; id: string; name: string }

const PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  android: 'Android',
}

const TUNNEL_LABELS: Record<string, string> = {
  opencode: 'OpenCode',
}

const DSH_INSTALL_COMMAND = 'dsh plugin --profile desktop add -w ds-harness-remote'

export function DevicesPage({ account, onSignedOut }: { account: string; onSignedOut: () => void }) {
  const [tab, setTab] = useState<DevicesTab>('devices')
  const [result, setResult] = useState<DeviceList>()
  const [tunnels, setTunnels] = useState<Tunnel[]>([])
  const [tunnelError, setTunnelError] = useState(false)
  const [tunnelLoaded, setTunnelLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loggingOut, setLoggingOut] = useState(false)
  const [error, setError] = useState('')
  const [updated, setUpdated] = useState('')
  const [renaming, setRenaming] = useState<RenameTarget>()
  const [newName, setNewName] = useState('')
  const [renameError, setRenameError] = useState('')
  const [savingName, setSavingName] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [copyState, setCopyState] = useState<CopyStatus>('idle')
  const [installCopy, setInstallCopy] = useState<CopyStatus>('idle')
  const [tunnelCopy, setTunnelCopy] = useState<{ service: string; target: 'url' | 'command'; status: CopyStatus }>()
  const [openTunnel, setOpenTunnel] = useState<OpenTunnelStatus>()
  const [openTunnelError, setOpenTunnelError] = useState(false)
  const [openTunnelLoaded, setOpenTunnelLoaded] = useState(false)
  const [openTunnelBusy, setOpenTunnelBusy] = useState<string>()
  const [openTunnelCopy, setOpenTunnelCopy] = useState<{ target: 'service' | 'pair' | 'url'; status: CopyStatus }>()
  const [nowTick, setNowTick] = useState(0)
  const copyTimer = useRef<number | undefined>(undefined)
  const installCopyTimer = useRef<number | undefined>(undefined)
  const tunnelCopyTimer = useRef<number | undefined>(undefined)
  const openTunnelCopyTimer = useRef<number | undefined>(undefined)
  const loadSeqRef = useRef(0)
  const toast = useToast()

  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    if (installCopyTimer.current !== undefined) window.clearTimeout(installCopyTimer.current)
    if (tunnelCopyTimer.current !== undefined) window.clearTimeout(tunnelCopyTimer.current)
    if (openTunnelCopyTimer.current !== undefined) window.clearTimeout(openTunnelCopyTimer.current)
  }, [])

  useEffect(() => {
    if (!openTunnel?.registration.open) return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [openTunnel?.registration.open])

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    const current = () => loadSeqRef.current === seq
    const handleUnauthorized = (err: unknown) => {
      if (!(err instanceof RequestError && err.status === 401)) return false
      if (current()) {
        onSignedOut()
        setLoading(false)
      }
      return true
    }
    const devicesPromise = api<DeviceList>('/account/devices').then(
      (value) => {
        if (!current()) return
        setResult(value)
        setLoading(false)
        setUpdated(new Date().toLocaleTimeString('zh-CN'))
      },
      (err) => {
        if (!current()) return
        if (handleUnauthorized(err)) return
        setError(err instanceof Error ? err.message : '加载失败，请重试。')
        setLoading(false)
      },
    )
    const tunnelsPromise = api<TunnelList>('/account/tunnels').then(
      (value) => {
        if (!current()) return
        setTunnels(value.items)
        setTunnelError(false)
        setTunnelLoaded(true)
      },
      (err) => {
        if (!current()) return
        if (handleUnauthorized(err)) return
        setTunnelError(true)
        setTunnelLoaded(true)
      },
    )
    const openTunnelPromise = api<OpenTunnelStatus>('/account/opentunnel').then(
      (value) => {
        if (!current()) return
        setOpenTunnel(value)
        setOpenTunnelError(false)
        setOpenTunnelLoaded(true)
      },
      (err) => {
        if (!current()) return
        if (handleUnauthorized(err)) return
        setOpenTunnelError(true)
        setOpenTunnelLoaded(true)
      },
    )
    void Promise.allSettled([devicesPromise, tunnelsPromise, openTunnelPromise])
  }, [onSignedOut])

  async function copyOpenTunnelValue(target: 'service' | 'pair' | 'url', value: string) {
    const ok = await copyText(value)
    setOpenTunnelCopy({ target, status: ok ? 'copied' : 'error' })
    if (openTunnelCopyTimer.current !== undefined) window.clearTimeout(openTunnelCopyTimer.current)
    openTunnelCopyTimer.current = window.setTimeout(() => setOpenTunnelCopy(undefined), 2000)
  }

  async function setRegistration(open: boolean) {
    if (openTunnelBusy) return
    setOpenTunnelBusy(open ? 'open' : 'close')
    try {
      const result = await api<{ registration: OpenTunnelStatus['registration'] }>('/account/opentunnel/registration', open ? { open: true, durationMinutes: 10, maxRegistrations: 1 } : { open: false })
      setOpenTunnel(current => current ? { ...current, registration: result.registration } : current)
      toast({ body: open ? '已开放临时注册窗口（10 分钟，1 台）' : '已关闭注册窗口，继续拦截陌生注册', type: 'info', uniqueID: 'open-tunnel-feedback' })
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) { onSignedOut(); return }
      toast({ body: err instanceof Error ? err.message : '操作失败，请重试。', type: 'error', uniqueID: 'open-tunnel-feedback' })
    } finally {
      setOpenTunnelBusy(undefined)
    }
  }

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

  async function copyInstallCommand() {
    const ok = await copyText(DSH_INSTALL_COMMAND)
    setInstallCopy(ok ? 'copied' : 'error')
    if (installCopyTimer.current !== undefined) window.clearTimeout(installCopyTimer.current)
    installCopyTimer.current = window.setTimeout(() => setInstallCopy('idle'), 2000)
  }

  async function copyTunnelValue(tunnel: Tunnel, target: 'url' | 'command', value: string) {
    const ok = await copyText(value)
    setTunnelCopy({ service: tunnel.service, target, status: ok ? 'copied' : 'error' })
    if (tunnelCopyTimer.current !== undefined) window.clearTimeout(tunnelCopyTimer.current)
    tunnelCopyTimer.current = window.setTimeout(() => setTunnelCopy(undefined), 2000)
  }

  function startRename(row: DeviceRow) {
    if (savingName || renaming) return
    setRenaming({ key: row.rowKey, kind: row.kind, id: row.kind === 'openTunnel' ? row.tunnelId! : row.deviceId })
    setNewName(row.displayName)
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
      if (renaming.kind === 'openTunnel') {
        await api(`/account/opentunnel/tunnels/${encodeURIComponent(renaming.id)}/name`, { name })
      } else {
        await api(`/devices/${encodeURIComponent(renaming.id)}/name`, { name })
      }
      setRenaming(undefined)
      setNewName('')
      toast({
        body: renaming.kind === 'openTunnel' ? 'OpenCode 设备名称已更新' : '设备名称已更新',
        type: 'info',
        uniqueID: 'devices-feedback',
      })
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

  function askDelete(row: DeviceRow) {
    if (deleting) return
    setPendingDelete({
      key: row.rowKey,
      kind: row.kind,
      id: row.kind === 'openTunnel' ? row.tunnelId! : row.deviceId,
      name: row.displayName,
    })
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
      if (target.kind === 'openTunnel') {
        await api(`/account/opentunnel/tunnels/${encodeURIComponent(target.id)}`, undefined, 'DELETE')
      } else {
        await api(`/account/devices/${encodeURIComponent(target.id)}`, undefined, 'DELETE')
      }
      if (renaming?.key === target.key) {
        setRenaming(undefined)
        setNewName('')
        setRenameError('')
      }
      setPendingDelete(undefined)
      setDeleteError('')
      toast({
        body: target.kind === 'openTunnel' ? `已删除 OpenCode 设备「${target.name}」` : `已删除设备「${target.name}」`,
        type: 'info',
        uniqueID: 'devices-feedback',
      })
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

  const deviceRows: DeviceRow[] = [...(result?.items ?? [])]
    .sort((a, b) => Number(b.online) - Number(a.online))
    .map((device): DeviceRow => ({
      ...device,
      rowKey: `device:${device.deviceId}`,
      kind: 'device',
      displayName: device.name,
    }))
  const openTunnelRows: DeviceRow[] = (openTunnel?.enabled ? openTunnel.tunnels : [])
    .map((tunnel): DeviceRow => {
      const displayName = tunnel.name?.trim() ? tunnel.name : `OpenCode · ${tunnel.id}`
      const online = !tunnel.disabled && (tunnel.online ?? (tunnel.activeBridges > 0 || tunnel.status === 'online'))
      return {
        deviceId: `open-tunnel:${tunnel.id}`,
        name: displayName,
        role: 'host',
        platform: 'opentunnel',
        clientVersion: '',
        online,
        rowKey: `open-tunnel:${tunnel.id}`,
        kind: 'openTunnel',
        tunnelId: tunnel.id,
        tunnelHostname: tunnel.hostname,
        tunnelDisabled: tunnel.disabled,
        tunnelCertExpiresAt: tunnel.certExpiresAt,
        displayName,
      }
    })
  const rows: DeviceRow[] = [...deviceRows, ...openTunnelRows]
    .sort((a, b) => Number(b.online) - Number(a.online))
  const onlineCount = rows.filter((row) => row.online).length
  const hasDeviceData = Boolean(result) || openTunnelLoaded
  const tunnelItems: Tunnel[] = tunnels.length > 0 ? tunnels : [{
    service: 'opencode',
    enabled: false,
    online: false,
    agentName: null,
    connectedAt: null,
    publicUrl: null,
    proxyHeaderRequired: false,
    proxyHeaderName: null,
  }]
  const legacyTunnelEnabled = tunnelItems.some(item => item.enabled)
  const showLegacyTunnel = legacyTunnelEnabled || !openTunnel?.enabled
  const tunnelServerOrigin = result?.serverUrl ?? (typeof window !== 'undefined' ? window.location.origin : '')
  const openTunnelOrigin = openTunnel?.publicUrl ?? tunnelServerOrigin
  const openTunnelRemainingSec = openTunnel?.registration.open && openTunnel.registration.expiresAt
    ? Math.max(0, Math.ceil((openTunnel.registration.expiresAt - Math.max(nowTick, Date.now())) / 1000))
    : 0
  const openTunnelServiceCommand = `opencode service set env OPENTUNNEL_API ${openTunnelOrigin}`
  const openTunnelPairCommand = `OPENTUNNEL_API=${openTunnelOrigin} opencode pair --remote`
  const openTunnelCount = openTunnel?.stats.tunnels ?? openTunnel?.tunnels.length ?? 0
  const openTunnelConnections = openTunnel?.stats.tunnelConnections ?? openTunnel?.stats.bridgesAttached ?? '-'
  const registrationBadge = openTunnel?.registration.open ? (
    <span className="devices-tab-badge">
      <StatusDot variant="warning" label="临时注册窗口开放" />
      <span>{openTunnelRemainingSec > 0 ? `${Math.floor(openTunnelRemainingSec / 60)}:${String(openTunnelRemainingSec % 60).padStart(2, '0')}` : '开放'}</span>
    </span>
  ) : undefined

  const columns: TableColumn<DeviceRow>[] = [
    {
      key: 'name',
      header: '设备名称',
      width: proportional(1.5, { minWidth: 260 }),
      renderCell: (device) => (renaming?.key === device.rowKey ? (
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
          <span className="device-name-block">
            <Text type="body" weight="semibold" className="device-name">{device.displayName}</Text>
            {device.kind === 'openTunnel' && device.tunnelHostname && (
              <Text as="span" type="body" color="secondary" className="device-name-sub">{device.tunnelHostname}</Text>
            )}
          </span>
          <IconButton
            label={`修改设备名称：${device.displayName}`}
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
      renderCell: (device) => {
        const disabled = device.kind === 'openTunnel' && Boolean(device.tunnelDisabled)
        const online = !disabled && device.online
        const label = disabled ? '已禁用' : online ? '在线' : '离线'
        return (
          <span className="status-cell">
            <StatusDot
              variant={disabled ? 'error' : online ? 'success' : 'neutral'}
              label={label}
            />
            <Text type="body" className="status-text">{label}</Text>
          </span>
        )
      },
    },
    {
      key: 'role',
      header: '角色',
      width: pixel(86),
      renderCell: (device) => (device.kind === 'openTunnel' ? 'OpenCode' : device.role === 'host' ? 'Host' : '客户端'),
    },
    {
      key: 'platform',
      header: '系统',
      width: pixel(100),
      renderCell: (device) => (device.kind === 'openTunnel' ? 'OpenTunnel' : PLATFORM_LABELS[device.platform] ?? device.platform),
    },
    {
      key: 'clientVersion',
      header: '插件版本',
      width: pixel(108),
      renderCell: (device) => (device.kind === 'openTunnel' ? '-' : device.clientVersion || '-'),
    },
    {
      key: 'harnessVersion',
      header: 'Harness 版本',
      width: pixel(120),
      renderCell: (device) => (device.kind === 'openTunnel' ? device.tunnelCertExpiresAt?.slice(0, 10) || '-' : device.harnessVersion || '-'),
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
            label={`删除设备：${device.displayName}`}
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

  const dialogOpen = Boolean(pendingDelete)
  const dialogDescription = deleteError
    ? `删除失败：${deleteError}`
    : pendingDelete?.kind === 'openTunnel'
      ? `删除后「${pendingDelete.name}」会立即断开当前连接并永久失效，该电脑之后需重新开放注册才能再次连，确定删除？`
      : `删除后「${pendingDelete?.name ?? ''}」需要重新登录才能再次连接，确定删除？`
  const panelId = tab === 'devices' ? 'devices-panel-list' : 'devices-panel-connect'
  const tabId = tab === 'devices' ? 'devices-tab-list' : 'devices-tab-connect'

  return (
    <div className="app-shell">
      <TopBar
        actions={(
          <div className="topbar-session-actions">
            <Button
              label="刷新"
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={15} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
              isLoading={loading}
              onClick={() => void load()}
            >
              <span className="topbar-action-label">刷新</span>
            </Button>
            <Button
              label="退出登录"
              variant="ghost"
              size="sm"
              icon={<LogOut size={15} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
              isLoading={loggingOut}
              onClick={() => void logout()}
            >
              <span className="topbar-action-label">退出登录</span>
            </Button>
          </div>
        )}
      />
      <main className="app-main devices-main" id="main-content">
        <div className="devices-page">
          <header className="devices-header">
            <div className="devices-heading">
              <Heading level={1} className="devices-title">我的设备</Heading>
              <div className="devices-summary">
                <span className="summary-item">{account}</span>
                <span className="summary-divider" aria-hidden="true" />
                <span className="summary-item">
                  {hasDeviceData
                    ? `${onlineCount} / ${rows.length} 台在线`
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
          </header>

          <TabList
            className="devices-tabs"
            value={tab}
            onChange={(value) => setTab(value as DevicesTab)}
            role="tablist"
            aria-label="设备与连接"
            hasDivider
          >
            <Tab id="devices-tab-list" value="devices" label="设备列表" panelId="devices-panel-list" />
            <Tab id="devices-tab-connect" value="connect" label="连接与配置" panelId="devices-panel-connect" endContent={registrationBadge} />
          </TabList>

          <section
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId}
            className="devices-tab-panel"
          >
            {tab === 'devices' ? (
              <>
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

                <section className="devices-list-section" aria-label="设备列表">
                  {loading && !hasDeviceData ? (
                    <div className="devices-state">
                      <Spinner size="md" label="正在加载设备…" />
                    </div>
                  ) : rows.length === 0 ? (
                    <div className="devices-state">
                      <EmptyState
                        icon={<Laptop size={28} strokeWidth={1.5} aria-hidden="true" focusable="false" />}
                        title="暂无设备"
                        description="在已安装 Remote 插件的 Host 或客户端登录后，或 OpenCode 电脑连接 OpenTunnel 后，设备会出现在这里。"
                        headingLevel={3}
                      />
                    </div>
                  ) : (
                    <div className="devices-table-surface">
                      <Table<DeviceRow>
                        data={rows}
                        columns={columns}
                        idKey="rowKey"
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
              </>
            ) : (
              <>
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

                <section className="tunnel-panel dsh-guide-panel" aria-label="两步直连（DSH 客户端接入）">
                  <div className="tunnel-head">
                    <Text as="span" type="body" weight="semibold" className="tunnel-title">两步直连（DSH 客户端接入）</Text>
                    <Text as="span" type="body" color="secondary" className="tunnel-hint">
                      在 DeepSeek Harness 桌面版中安装 Remote 插件，并连接到本服务。
                    </Text>
                  </div>
                  <div className="guide-steps">
                    <section className="guide-step" aria-labelledby="dsh-guide-install">
                      <Heading level={3} id="dsh-guide-install" className="guide-step-title">第一步 · 安装插件</Heading>
                      <p className="pane-copy guide-step-copy">DeepSeek Harness 桌面版已支持 Remote。需要手动安装时，可在官方 dsh 启动器中执行下面的命令。</p>
                      <div className="install-block">
                        <div className="install-head">
                          <Text as="span" type="body" color="secondary" className="field-caption">DSH 命令</Text>
                          <span
                            className="copy-feedback"
                            data-state={installCopy}
                            role="status"
                            aria-live="polite"
                          >
                            {installCopy === 'copied' ? '已复制' : installCopy === 'error' ? '复制失败' : ''}
                          </span>
                        </div>
                        <div className="install-command">
                          <Code className="install-command-code">{DSH_INSTALL_COMMAND}</Code>
                          <IconButton
                            label={installCopy === 'copied' ? '已复制安装命令' : installCopy === 'error' ? '复制失败，点击重试' : '复制安装命令'}
                            icon={installCopy === 'copied'
                              ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
                              : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                            variant="ghost"
                            size="sm"
                            tooltip={installCopy === 'copied' ? '已复制' : '复制安装命令'}
                            onClick={() => void copyInstallCommand()}
                          />
                        </div>
                      </div>
                    </section>
                    <section className="guide-step guide-step-next" aria-labelledby="dsh-guide-connect">
                      <Heading level={3} id="dsh-guide-connect" className="guide-step-title">第二步 · 登录接入</Heading>
                      <p className="pane-copy guide-step-copy">
                        在 DeepSeek Harness 桌面版中启用 Remote 插件，填入本服务地址 <Code className="guide-inline-code">{tunnelServerOrigin}</Code> 并登录，即可在「设备列表」中查看和管理设备。
                      </p>
                    </section>
                  </div>
                </section>

                <section className="tunnel-panel open-tunnel-panel" aria-label="OpenTunnel 官方穿透">
                  <div className="tunnel-head">
                    <Text as="span" type="body" weight="semibold" className="tunnel-title">OpenTunnel 官方穿透</Text>
                    <Text as="span" type="body" color="secondary" className="tunnel-hint">
                      并排部署的官方 OpenTunnel Server：电脑端自动建连，手机端扫配对码即可连接。
                    </Text>
                  </div>
                  {openTunnelError ? (
                    <Text as="p" display="block" type="body" color="secondary" className="tunnel-note">OpenTunnel 状态获取失败，请点击顶部「刷新」重试。</Text>
                  ) : !openTunnelLoaded ? (
                    <Skeleton width={240} height={20} radius={1} />
                  ) : !openTunnel?.enabled ? (
                    <details className="tunnel-config-help">
                      <summary className="tunnel-config-summary">未启用 · 如何配置</summary>
                      <Text as="p" display="block" type="body" color="secondary" className="tunnel-config-copy">
                        在服务端配置 <code className="guide-inline-code">DSH_SERVER_OPENTUNNEL_HOST</code>、<code className="guide-inline-code">DSH_SERVER_OPENTUNNEL_UPSTREAM_URL</code>（内部 http:// 地址）及可选的 <code className="guide-inline-code">DSH_SERVER_OPENTUNNEL_ADMIN_TOKEN</code>、<code className="guide-inline-code">DSH_SERVER_OPENTUNNEL_PUBLIC_URL</code> 后重启服务。
                      </Text>
                    </details>
                  ) : (
                    <>
                      <div className="open-tunnel-metrics">
                        <span className="summary-item">API：<Code className="tunnel-url">{openTunnelOrigin}</Code></span>
                        <IconButton
                          label={openTunnelCopy?.target === 'url' && openTunnelCopy.status === 'copied' ? '已复制 API 地址' : '复制 API 地址'}
                          icon={openTunnelCopy?.target === 'url' && openTunnelCopy.status === 'copied' ? <Check size={15} strokeWidth={1.75} /> : <Copy size={15} strokeWidth={1.75} />}
                          variant="ghost" size="sm" tooltip="复制 API 地址"
                          onClick={() => void copyOpenTunnelValue('url', openTunnelOrigin)}
                        />
                        <span className="summary-divider" aria-hidden="true" />
                        <span className="summary-item">在线桥接：{openTunnel.activeBridges}</span>
                        <span className="summary-divider" aria-hidden="true" />
                        <span className="summary-item">活跃连接：{openTunnelConnections}</span>
                        <span className="summary-divider" aria-hidden="true" />
                        <span className="summary-item">已注册隧道：{openTunnelCount}</span>
                      </div>

                      <div className="open-tunnel-registration">
                        <div className="tunnel-status-line">
                          <Text as="span" type="body" weight="semibold">临时注册窗口</Text>
                          <StatusDot variant={openTunnel.registration.open ? 'warning' : 'neutral'} label="注册窗口" />
                          <Text as="span" type="body" color="secondary">
                            {openTunnel.registration.open
                              ? `开放中 · 剩余 ${Math.floor(openTunnelRemainingSec / 60)} 分 ${openTunnelRemainingSec % 60} 秒 · 剩余 ${openTunnel.registration.remainingUses} 次`
                              : '已关闭（拦截陌生注册）'}
                          </Text>
                        </div>
                        <div className="devices-actions">
                          <Button
                            label="开放 10 分钟注册（1 台）" variant="primary" size="sm"
                            isLoading={openTunnelBusy === 'open'}
                            isDisabled={Boolean(openTunnelBusy) || openTunnel.registration.open}
                            onClick={() => void setRegistration(true)}
                          />
                          <Button
                            label="立即关闭" variant="secondary" size="sm"
                            isLoading={openTunnelBusy === 'close'}
                            isDisabled={Boolean(openTunnelBusy) || !openTunnel.registration.open}
                            onClick={() => void setRegistration(false)}
                          />
                        </div>
                      </div>

                      <Text as="p" display="block" type="body" color="secondary" className="tunnel-note">
                        已注册的 OpenCode 设备在「设备列表」中统一管理。
                      </Text>

                      <div className="tunnel-command-block">
                        <div className="install-head">
                          <Text as="span" type="body" color="secondary" className="field-caption">电脑端一键复制：把 OpenCode 接到本 OpenTunnel</Text>
                          <span className="copy-feedback" data-state={openTunnelCopy?.target === 'service' ? openTunnelCopy.status : 'idle'} role="status" aria-live="polite">
                            {openTunnelCopy?.target === 'service' && openTunnelCopy.status === 'copied' ? '已复制' : openTunnelCopy?.target === 'service' && openTunnelCopy.status === 'error' ? '复制失败' : ''}
                          </span>
                        </div>
                        <div className="install-command tunnel-command">
                          <Code className="install-command-code tunnel-command-code">{openTunnelServiceCommand}</Code>
                          <IconButton
                            label="复制后台服务 OPENTUNNEL_API 配置命令" icon={<Copy size={16} strokeWidth={1.75} />}
                            variant="ghost" size="sm" tooltip="复制命令"
                            onClick={() => void copyOpenTunnelValue('service', openTunnelServiceCommand)}
                          />
                        </div>
                        <div className="install-head">
                          <Text as="span" type="body" color="secondary" className="field-caption">首次配对（PowerShell 使用 <code className="guide-inline-code">$env:OPENTUNNEL_API="{openTunnelOrigin}"; opencode pair --remote</code>；Bash 如下）</Text>
                          <span className="copy-feedback" data-state={openTunnelCopy?.target === 'pair' ? openTunnelCopy.status : 'idle'} role="status" aria-live="polite">
                            {openTunnelCopy?.target === 'pair' && openTunnelCopy.status === 'copied' ? '已复制' : openTunnelCopy?.target === 'pair' && openTunnelCopy.status === 'error' ? '复制失败' : ''}
                          </span>
                        </div>
                        <div className="install-command tunnel-command">
                          <Code className="install-command-code tunnel-command-code">{openTunnelPairCommand}</Code>
                          <IconButton
                            label="复制首次配对命令" icon={<Copy size={16} strokeWidth={1.75} />}
                            variant="ghost" size="sm" tooltip="复制命令"
                            onClick={() => void copyOpenTunnelValue('pair', openTunnelPairCommand)}
                          />
                        </div>
                      </div>
                    </>
                  )}
                </section>

                {showLegacyTunnel && (
                  <section className="tunnel-panel" aria-label="远程隧道">
                    <div className="tunnel-head">
                      <Text as="span" type="body" weight="semibold" className="tunnel-title">
                        远程隧道（OpenCode）
                      </Text>
                      <Text as="span" type="body" color="secondary" className="tunnel-hint">
                        由私人自部署 Server 在应用层转发到电脑上的 OpenCode，不同于 DSH 的端到端盲转发。
                      </Text>
                    </div>
                    <div className="tunnel-list">
                      {tunnelItems.map((tunnel) => {
                        const statusKind = tunnelError
                          ? 'failed'
                          : !tunnelLoaded
                            ? 'loading'
                            : tunnel.online
                              ? 'online'
                              : tunnel.enabled
                                ? 'waiting'
                                : 'disabled'
                        const statusLabel = statusKind === 'failed'
                          ? '状态获取失败'
                          : statusKind === 'loading'
                            ? '正在获取状态…'
                            : statusKind === 'online'
                              ? '电脑已连接'
                              : statusKind === 'waiting'
                                ? '等待电脑连接'
                                : '未配置'
                        const dotVariant = statusKind === 'online'
                          ? 'success'
                          : statusKind === 'waiting'
                            ? 'warning'
                            : statusKind === 'failed'
                              ? 'error'
                              : 'neutral'
                        const urlCopy = tunnelCopy?.service === tunnel.service && tunnelCopy.target === 'url'
                          ? tunnelCopy.status
                          : 'idle'
                        const commandCopy = tunnelCopy?.service === tunnel.service && tunnelCopy.target === 'command'
                          ? tunnelCopy.status
                          : 'idle'
                        const connectCommand = `$env:DSH_TUNNEL_SECRET="<你的隧道密钥>"; node apps/server/dist/tunnel-cli.js --server ${tunnelServerOrigin} --service opencode --target http://127.0.0.1:4096`
                        let publicUrlIsLocalhost = false
                        if (tunnel.publicUrl) {
                          try {
                            const hostname = new URL(tunnel.publicUrl).hostname.toLowerCase()
                            publicUrlIsLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
                          } catch {
                            publicUrlIsLocalhost = false
                          }
                        }
                        return (
                          <div className="tunnel-item" key={tunnel.service}>
                            <div className="tunnel-status-line">
                              <Text as="span" type="body" weight="semibold" className="tunnel-service">
                                {TUNNEL_LABELS[tunnel.service] ?? tunnel.service}
                              </Text>
                              <StatusDot variant={dotVariant} label={statusLabel} />
                              <Text as="span" type="body" color="secondary" className="tunnel-state">
                                {statusLabel}
                              </Text>
                              {statusKind === 'online' && tunnel.agentName && (
                                <Text as="span" type="body" color="secondary" className="tunnel-agent">
                                  电脑：{tunnel.agentName}
                                </Text>
                              )}
                            </div>

                            {statusKind === 'failed' && (
                              <Text as="p" display="block" type="body" color="secondary" className="tunnel-note">
                                无法获取隧道状态，请点击顶部「刷新」重试。
                              </Text>
                            )}

                            {statusKind === 'disabled' && (
                              <details className="tunnel-config-help">
                                <summary className="tunnel-config-summary">如何启用隧道</summary>
                                <Text as="p" display="block" type="body" color="secondary" className="tunnel-config-copy">
                                  在服务端设置 <code className="guide-inline-code">DSH_SERVER_TUNNEL_SECRET</code>（至少 16 字符）与 <code className="guide-inline-code">DSH_SERVER_OPENCODE_HOST</code> 或 <code className="guide-inline-code">DSH_SERVER_OPENCODE_PORT</code> 后重启服务，再在电脑上运行隧道客户端挂接。
                                </Text>
                              </details>
                            )}

                            {(statusKind === 'online' || statusKind === 'waiting') && (
                              <ol className="tunnel-steps">
                                <li className="tunnel-step">
                                  <Heading level={3} className="tunnel-step-title">第一步 · 启动电脑上的 OpenCode</Heading>
                                  <Text as="p" display="block" type="body" color="secondary" className="tunnel-step-copy">
                                    先确认电脑上的 OpenCode 服务地址：前台 <code className="guide-inline-code">opencode serve</code> 默认从端口 4096 开始；托管服务可在终端用 <code className="guide-inline-code">opencode service status</code> 查看地址，Windows 默认端口 28894，macOS / Linux 默认 49374。
                                  </Text>
                                </li>
                                <li className="tunnel-step">
                                  <Heading level={3} className="tunnel-step-title">第二步 · 把电脑挂接到本服务</Heading>
                                  <Text as="p" display="block" type="body" color="secondary" className="tunnel-step-copy">
                                    在电脑本机执行下面命令，把 <code className="guide-inline-code">&lt;你的隧道密钥&gt;</code> 替换为服务端 <code className="guide-inline-code">DSH_SERVER_TUNNEL_SECRET</code>；如果 OpenCode 端口不同，修改 <code className="guide-inline-code">--target</code>。
                                  </Text>
                                  <div className="tunnel-command-block">
                                    <div className="install-head">
                                      <Text as="span" type="body" color="secondary" className="field-caption">电脑端挂接命令</Text>
                                      <span
                                        className="copy-feedback"
                                        data-state={commandCopy}
                                        role="status"
                                        aria-live="polite"
                                      >
                                        {commandCopy === 'copied' ? '已复制' : commandCopy === 'error' ? '复制失败' : ''}
                                      </span>
                                    </div>
                                    <div className="install-command tunnel-command">
                                      <Code className="install-command-code tunnel-command-code">{connectCommand}</Code>
                                      <IconButton
                                        label={commandCopy === 'copied' ? '挂接命令已复制' : commandCopy === 'error' ? '复制失败，点击重试' : '复制挂接命令'}
                                        icon={commandCopy === 'copied'
                                          ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
                                          : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                                        variant="ghost"
                                        size="sm"
                                        tooltip={commandCopy === 'copied' ? '已复制' : '复制挂接命令'}
                                        onClick={() => void copyTunnelValue(tunnel, 'command', connectCommand)}
                                      />
                                    </div>
                                  </div>
                                </li>
                                <li className="tunnel-step">
                                  <Heading level={3} className="tunnel-step-title">第三步 · 在 OpenCode 手机端「新建服务器」填写</Heading>
                                  <Text as="p" display="block" type="body" color="secondary" className="tunnel-step-copy">
                                    服务器 URL 填下方地址，可一键复制：
                                  </Text>
                                  {tunnel.publicUrl ? (
                                    <div className="tunnel-url-row">
                                      <Code className="tunnel-url">{tunnel.publicUrl}</Code>
                                      <span
                                        className="copy-feedback"
                                        data-state={urlCopy}
                                        role="status"
                                        aria-live="polite"
                                      >
                                        {urlCopy === 'copied' ? '已复制' : urlCopy === 'error' ? '复制失败' : ''}
                                      </span>
                                      <IconButton
                                        label={urlCopy === 'copied' ? '服务器地址已复制' : urlCopy === 'error' ? '复制失败，点击重试' : '复制服务器地址'}
                                        icon={urlCopy === 'copied'
                                          ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
                                          : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
                                        variant="ghost"
                                        size="sm"
                                        tooltip={urlCopy === 'copied' ? '已复制' : '复制服务器地址'}
                                        onClick={() => void copyTunnelValue(tunnel, 'url', tunnel.publicUrl ?? '')}
                                      />
                                    </div>
                                  ) : (
                                    <Text as="p" display="block" type="body" color="secondary" className="tunnel-note">
                                      服务端尚未生成可展示的服务器地址。
                                    </Text>
                                  )}
                                  {tunnel.publicUrl && publicUrlIsLocalhost && (
                                    <Text as="p" display="block" type="body" color="secondary" className="tunnel-note tunnel-localhost-note">
                                      当前地址是本机回环地址；跨网络手机访问需在服务端配置公网域名或局域网地址（<code className="guide-inline-code">DSH_SERVER_OPENCODE_PUBLIC_URL</code>）。
                                    </Text>
                                  )}
                                  <Text as="p" display="block" type="body" color="secondary" className="tunnel-step-copy">
                                    用户名填 <code className="guide-inline-code">opencode</code>，密码填电脑上 OpenCode 的服务密码。
                                  </Text>
                                  {tunnel.proxyHeaderRequired && (
                                    <Text as="p" display="block" type="body" color="secondary" className="tunnel-step-copy">
                                      已开启代理密钥保护：在手机端「+ 添加请求头」中填写 <code className="guide-inline-code">{tunnel.proxyHeaderName ?? 'X-DSH-Proxy-Key'}</code>（值见服务端配置）。它不同于电脑端隧道密钥，且部分浏览器原生请求可能不支持自定义请求头。
                                    </Text>
                                  )}
                                </li>
                              </ol>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}
              </>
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

export default DevicesPage
