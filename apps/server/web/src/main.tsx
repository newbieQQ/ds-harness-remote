import { createRoot } from 'react-dom/client'
import { Suspense, lazy, useCallback, useEffect, useState } from 'react'
import '@astryxdesign/core/reset.css'
import '@astryxdesign/core/astryx.css'
import '@astryxdesign/theme-neutral/theme.css'
import './selfhost.css'
import { InternationalizationProvider } from '@astryxdesign/core/i18n'
import zhCN from '@astryxdesign/core/locales/zh-CN.generated.js'
import { Spinner } from '@astryxdesign/core/Spinner'
import { Theme } from '@astryxdesign/core/theme'
import { ToastViewport } from '@astryxdesign/core/Toast'
import { neutralTheme } from '@astryxdesign/theme-neutral/built'
import { api, RequestError, type Account } from './api'
import { HomePage } from './HomePage'
import { ThemeProvider, useColorTheme } from './theme'

const DevicesPage = lazy(() => import('./DevicesPage'))

function App() {
  const [account, setAccount] = useState<Account | null>()
  const [error, setError] = useState<string>()
  const [path, setPath] = useState(() => window.location.pathname)
  // replaceState keeps redirected/auth-guarded history entries from piling up, so browser back
  // does not land on a stale "/" or /app/remote entry that bounces through a guard again.
  const replace = useCallback((next: string) => {
    if (window.location.pathname !== next) window.history.replaceState({}, '', next)
    setPath(next)
  }, [])
  const go = useCallback((next: string) => {
    if (window.location.pathname !== next) window.history.pushState({}, '', next)
    setPath(next)
  }, [])
  const signedOut = useCallback(() => {
    setAccount(null)
    replace('/app/login')
  }, [replace])

  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname)
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    api<Account>('/auth/me').then(setAccount).catch((err) => {
      if (!(err instanceof RequestError && err.status === 401)) {
        setError(err instanceof Error ? err.message : '无法连接服务。')
      }
      setAccount(null)
    })
  }, [])

  // Unauthenticated users see the compact entry page at "/" or /app/login; signed-in users are
  // sent to /app/remote; other frontend paths fall back by auth state.
  useEffect(() => {
    if (account === undefined) return
    if (account) {
      if (path !== '/app/remote') replace('/app/remote')
    } else if (path !== '/' && path !== '/app/login') {
      replace('/app/login')
    }
  }, [account, path, replace])

  const login = useCallback((next: Account) => {
    setAccount(next)
    go('/app/remote')
  }, [go])

  return account === undefined
    ? (
      <div className="route-loading" role="status" aria-live="polite">
        <Spinner size="md" label="正在检查登录状态…" />
      </div>
    )
    : account
      ? (
        <Suspense
          fallback={(
            <div className="route-loading" role="status" aria-live="polite">
              <Spinner size="md" label="正在加载设备…" />
            </div>
          )}
        >
          <DevicesPage account={account.account} onSignedOut={signedOut} />
        </Suspense>
      )
      : <HomePage onAuthSuccess={login} initialError={error} />
}

function ThemedApp() {
  const { colorTheme } = useColorTheme()
  return (
    <InternationalizationProvider locale="zh-CN" messages={{ 'zh-CN': zhCN }}>
      <Theme theme={neutralTheme} mode={colorTheme}>
        <ToastViewport position="topEnd" maxVisible={3} inset={{ top: 72 }}>
          <App />
        </ToastViewport>
      </Theme>
    </InternationalizationProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <ThemedApp />
  </ThemeProvider>
)
