import { useState, type FormEvent } from 'react'
import { Banner } from '@astryxdesign/core/Banner'
import { Button } from '@astryxdesign/core/Button'
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput'
import { TextInput } from '@astryxdesign/core/TextInput'
import { api, type Account } from './api'

export function LoginPanel({
  onAuthSuccess,
  initialError,
}: {
  onAuthSuccess: (account: Account) => void
  initialError?: string
}) {
  const [loading, setLoading] = useState(false)
  const [email, setEmail] = useState('')
  const [passwordValue, setPasswordValue] = useState('')
  const [rememberDevice, setRememberDevice] = useState(true)
  const [emailError, setEmailError] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const [error, setError] = useState(initialError ?? '')

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (loading) return
    const trimmedEmail = email.trim()
    let nextEmailError = ''
    let nextPasswordError = ''
    if (!trimmedEmail) nextEmailError = '请输入账号'
    else if (trimmedEmail.length > 254) nextEmailError = '账号不能超过 254 个字符'
    if (!passwordValue) nextPasswordError = '请输入密码'
    else if (passwordValue.length > 1024) nextPasswordError = '密码不能超过 1024 个字符'
    setEmailError(nextEmailError)
    setPasswordError(nextPasswordError)
    if (nextEmailError || nextPasswordError) return
    setLoading(true)
    setError('')
    try {
      const result = await api<Account>('/auth/login', {
        email: trimmedEmail,
        password: passwordValue,
        rememberDevice,
      })
      setPasswordValue('')
      setPasswordError('')
      onAuthSuccess(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败，请重试。')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="login-panel">
      <p className="pane-copy login-hint">登录后查看并管理已授权的设备。</p>
      {error && (
        <Banner
          className="pane-banner"
          status="error"
          title={error}
          collapsible={false}
          container="section"
          role="alert"
        />
      )}
      <form className="login-form" onSubmit={submit} noValidate>
        <TextInput
          label="账号"
          type="text"
          value={email}
          onChange={(value) => {
            setEmail(value)
            if (emailError) setEmailError('')
          }}
          placeholder="请输入账号"
          autoComplete="username"
          isRequired
          size="lg"
          width="100%"
          isDisabled={loading}
          status={emailError ? { type: 'error', message: emailError } : undefined}
        />
        <TextInput
          label="密码"
          type="password"
          value={passwordValue}
          onChange={(value) => {
            setPasswordValue(value)
            if (passwordError) setPasswordError('')
          }}
          placeholder="请输入密码"
          autoComplete="current-password"
          isRequired
          size="lg"
          width="100%"
          isDisabled={loading}
          status={passwordError ? { type: 'error', message: passwordError } : undefined}
        />
        <CheckboxInput
          className="login-remember"
          label="记住当前设备（30 天）"
          value={rememberDevice}
          onChange={setRememberDevice}
          size="md"
          width="100%"
          isDisabled={loading}
        />
        <div className="login-submit">
          <Button
            type="submit"
            label="登录"
            variant="primary"
            size="lg"
            width="100%"
            isLoading={loading}
          />
        </div>
      </form>
    </div>
  )
}
