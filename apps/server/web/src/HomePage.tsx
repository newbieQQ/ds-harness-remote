import { Card } from '@astryxdesign/core/Card'
import { Heading } from '@astryxdesign/core/Heading'
import { Text } from '@astryxdesign/core/Text'
import { Laptop, Monitor, ShieldCheck } from 'lucide-react'
import type { Account } from './api'
import { LoginPanel } from './LoginPanel'
import { SiteFooter } from './SiteFooter'
import { TopBar } from './TopBar'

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

export function HomePage({
  onAuthSuccess,
  initialError,
}: {
  onAuthSuccess: (account: Account) => void
  initialError?: string
}) {
  return (
    <div className="app-shell">
      <TopBar />
      <main className="app-main entry-main" id="main-content">
        <div className="entry-page">
          <EntryIntro />
          <Card padding={0} className="entry-card">
            <div className="entry-card-inner">
              <Heading level={2} id="entry-login-title" className="entry-card-title">登录</Heading>
              <section aria-labelledby="entry-login-title">
                <LoginPanel onAuthSuccess={onAuthSuccess} initialError={initialError} />
              </section>
            </div>
          </Card>
        </div>
      </main>
      <SiteFooter />
    </div>
  )
}
