import type { Translate } from '../client-locale.js'
import { messageOf } from './presentation.js'
import type { ClientReact, PluginSettingsView } from './types.js'

type DataSavingMode = 'off' | 'go' | 'pro'
type Control = <T>(endpoint: string, payload?: unknown) => Promise<T>

const MODES: readonly DataSavingMode[] = ['off', 'go', 'pro']

function modeLabel(mode: DataSavingMode, t: Translate): string {
  return t(mode === 'off' ? 'dataSavingOff' : mode === 'go' ? 'dataSavingGo' : 'dataSavingPro')
}

export function createDataSavingSwitch(React: ClientReact) {
  return function DataSavingSwitch(props: {
    control: Control
    t: Translate
    disabled?: boolean
    onChanged?: (view: PluginSettingsView) => void
  }): unknown {
    const { control, t, disabled = false } = props
    const [mode, setMode] = React.useState<DataSavingMode>('go')
    const [busy, setBusy] = React.useState(false)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [error, setError] = React.useState<string | undefined>(undefined)

    React.useEffect(() => {
      let active = true
      void control<PluginSettingsView>('settings.get').then(view => {
        if (!active) return
        const current = view.config.dataSavingMode
        setMode(current === 'off' || current === 'pro' ? current : 'go')
      }).catch(() => undefined)
      return () => { active = false }
    }, [control])

    const select = async (next: DataSavingMode): Promise<void> => {
      if (busy || disabled || next === mode) return
      setBusy(true)
      setNotice(undefined)
      setError(undefined)
      try {
        const view = await control<PluginSettingsView>('settings.dataSaving.set', { mode: next })
        const saved = view.config.dataSavingMode
        setMode(saved === 'off' || saved === 'pro' ? saved : next)
        setNotice(t('dataSavingSaved'))
        props.onChanged?.(view)
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    return React.createElement('div', { className: 'dshRemoteAuthorizationSetting dshRemoteDataSaving' },
      React.createElement('div', null,
        React.createElement('strong', null, t('dataSaving')),
        React.createElement('p', null, t('dataSavingHint'))),
      React.createElement('div', {
        className: 'dshRemoteDataSavingChoices',
        role: 'group',
        'aria-label': t('dataSaving'),
      }, ...MODES.map(value => React.createElement('button', {
        key: value,
        type: 'button',
        'aria-pressed': mode === value,
        disabled: busy || disabled,
        className: mode === value ? 'dshRemoteDataSavingChoice isActive' : 'dshRemoteDataSavingChoice',
        onClick: () => { void select(value) },
      }, modeLabel(value, t)))),
      notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
      error === undefined ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error),
    )
  }
}
