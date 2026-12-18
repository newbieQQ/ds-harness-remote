import { useEffect, useRef, useState } from 'react'
import { Card } from '@astryxdesign/core/Card'
import { Code } from '@astryxdesign/core/Code'
import { Heading } from '@astryxdesign/core/Heading'
import { IconButton } from '@astryxdesign/core/IconButton'
import { Tab, TabList } from '@astryxdesign/core/TabList'
import { Text } from '@astryxdesign/core/Text'
import { Check, Copy, Laptop, Monitor, ShieldCheck } from 'lucide-react'
import type { Account } from './api'
import { copyText } from './clipboard'
import { LoginPanel } from './LoginPanel'
import { SiteFooter } from './SiteFooter'
import { TopBar } from './TopBar'

const DSH_COMMAND = 'dsh plugin --profile web add ds-harness-remote@0.6.3'

type EntryTab = 'login' | 'direct'

type CopyStatus = 'idle' | 'copied' | 'error'

const HIGHLIGHTS = [
  { Glyph: Monitor, title: '工作区不离开电脑', description: '源码和工作区文件保留在 Host 上。' },
  { Glyph: Laptop, title: '设备明确可见', description: '登录后可查看已授权设备及在线状态。' },
  { Glyph: ShieldCheck, title: '连接端到端加密', description: '只有经过授权的设备可以继续工作。' },
]

function EntryIntro() {
  return (
    <section className="entry-intro" aria-labelledby="entry-title">
      <Heading id="entry-title" level={1} className="entry-title">一次连接，随时可用。</Heading>
      <Text as="p" display="block" type="body" color="secondary" className="entry-lead">
        让手机或另一台电脑安全连接到运行 DeepSeek Harness 的工作电脑，随时查看进度并继续工作。
      </Text>
      <ul className="entry-points">
        {HIGHLIGHTS.map(({ Glyph, title, description }) => (
          <li className="entry-point" key={title}>
            <Glyph
              className="entry-point-icon"
              size={17}
              strokeWidth={1.75}
              aria-hidden="true"
              focusable="false"
            />
            <span className="entry-point-copy">
              <Text as="span" type="body" weight="semibold" className="entry-point-title">{title}</Text>
              <Text as="span" type="body" color="secondary" className="entry-point-desc">{description}</Text>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function InstallCommand({ value }: { value: string }) {
  const [status, setStatus] = useState<CopyStatus>('idle')
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current)
  }, [])

  async function handleCopy() {
    const ok = await copyText(value)
    setStatus(ok ? 'copied' : 'error')
    if (timer.current !== undefined) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setStatus('idle'), 2000)
  }

  const copied = status === 'copied'
  const feedback = status === 'copied' ? '已复制' : status === 'error' ? '复制失败，请手动复制' : ''
  const buttonLabel = copied ? '已复制安装命令' : status === 'error' ? '复制失败，点击重试' : '复制安装命令'

  return (
    <div className="install-block">
      <div className="install-head">
        <Text as="span" type="body" color="secondary" className="field-caption">DSH 命令</Text>
        <span
          className="copy-feedback"
          data-state={status}
          role="status"
          aria-live="polite"
        >
          {feedback}
        </span>
      </div>
      <div className="install-command">
        <Code className="install-command-code">{value}</Code>
        <IconButton
          label={buttonLabel}
          icon={copied
            ? <Check size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />
            : <Copy size={16} strokeWidth={1.75} aria-hidden="true" focusable="false" />}
          variant="ghost"
          size="sm"
          tooltip={buttonLabel}
          onClick={() => void handleCopy()}
        />
      </div>
    </div>
  )
}

function DirectConnectTab() {
  return (
    <div className="guide-steps">
      <section className="guide-step" aria-labelledby="guide-step-install">
        <Heading level={2} id="guide-step-install" className="guide-step-title">第一步 · 安装插件</Heading>
        <p className="pane-copy guide-step-copy">DeepSeek Harness 桌面版已支持 Remote。需要手动安装时，请在 DSH profile 中使用下面的固定版本。</p>
        <InstallCommand value={DSH_COMMAND} />
      </section>
      <section className="guide-step guide-step-next" aria-labelledby="guide-step-connect">
        <Heading level={2} id="guide-step-connect" className="guide-step-title">第二步 · 登录接入</Heading>
        <p className="pane-copy guide-step-copy">
          在 DeepSeek Harness 桌面版中启用 Remote 插件，填入本服务地址 <Code className="guide-inline-code">{window.location.origin}</Code> 并登录。完成后切换到「登录」标签页即可管理设备。
        </p>
      </section>
    </div>
  )
}

export function HomePage({
  onAuthSuccess,
  initialError,
}: {
  onAuthSuccess: (account: Account) => void
  initialError?: string
}) {
  const [tab, setTab] = useState<EntryTab>('login')
  const panelId = `entry-panel-${tab}`
  const tabId = `entry-tab-${tab}`

  return (
    <div className="app-shell">
      <TopBar />
      <main className="app-main entry-main" id="main-content">
        <div className="entry-page">
          <EntryIntro />
          <Card padding={0} className="entry-card">
            <div className="entry-card-inner">
              <TabList
                className="entry-tabs"
                value={tab}
                onChange={(value) => setTab(value as EntryTab)}
                role="tablist"
                aria-label="开始使用"
                layout="fill"
                hasDivider
              >
                <Tab id="entry-tab-login" value="login" label="登录" panelId="entry-panel-login" />
                <Tab id="entry-tab-direct" value="direct" label="两步直连" panelId="entry-panel-direct" />
              </TabList>
              <section
                id={panelId}
                role="tabpanel"
                aria-labelledby={tabId}
                className="entry-pane"
              >
                <div className="pane-inner">
                  {tab === 'login' && <LoginPanel onAuthSuccess={onAuthSuccess} initialError={initialError} />}
                  {tab === 'direct' && <DirectConnectTab />}
                </div>
              </section>
            </div>
          </Card>
        </div>
      </main>
      <SiteFooter />
    </div>
  )
}
