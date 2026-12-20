import type { LocaleKey, Translate } from '../client-locale.js'
import { messageOf } from './presentation.js'
import type { ClientReact, PluginSettingsView } from './types.js'

type DataSavingMode = 'off' | 'go' | 'pro'
type Control = <T>(endpoint: string, payload?: unknown) => Promise<T>

const MODES: readonly DataSavingMode[] = ['off', 'go', 'pro']
const MODE_INDEX: Record<DataSavingMode, number> = { off: 0, go: 1, pro: 2 }
const MODE_SUMMARY: Record<DataSavingMode, {
  title: LocaleKey
  desc: LocaleKey
  chips: readonly LocaleKey[]
}> = {
  off: {
    title: 'dataSavingSummaryOffTitle',
    desc: 'dataSavingSummaryOffDesc',
    chips: ['dataSavingChipFullHistory', 'dataSavingChipNoTrim'],
  },
  go: {
    title: 'dataSavingSummaryGoTitle',
    desc: 'dataSavingSummaryGoDesc',
    chips: ['dataSavingChipRecent', 'dataSavingChipCompactTools', 'dataSavingChipKeepUi'],
  },
  pro: {
    title: 'dataSavingSummaryProTitle',
    desc: 'dataSavingSummaryProDesc',
    chips: ['dataSavingChipRecent', 'dataSavingChipFilterReasoning', 'dataSavingChipLiveStream'],
  },
}

function modeLabel(mode: DataSavingMode, t: Translate): string {
  return t(mode === 'off' ? 'dataSavingOff' : mode === 'go' ? 'dataSavingGo' : 'dataSavingPro')
}

function modeIcon(React: ClientReact, mode: DataSavingMode): unknown {
  const props = {
    className: 'dshRemoteDsOptIcon',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }
  if (mode === 'off') {
    return React.createElement('svg', props,
      React.createElement('circle', { cx: 8, cy: 8, r: 5 }),
      React.createElement('path', { d: 'M4.5 11.5l7-7' }))
  }
  if (mode === 'go') {
    return React.createElement('svg', props,
      React.createElement('path', { d: 'M8.5 1.8L3.8 8.4h3.4l-.7 5.8 4.7-6.6H7.8z' }))
  }
  return React.createElement('svg', props,
    React.createElement('path', { d: 'M8 1.8l1.5 4.2L13.7 8l-4.2 1.5L8 13.7l-1.5-4.2L2.3 8l4.2-2z' }),
    React.createElement('path', { d: 'M12.5 2.2v2M11.5 3.2h2' }))
}

export function createDataSavingSwitch(React: ClientReact) {
  return function DataSavingSwitch(props: {
    control: Control
    t: Translate
    disabled?: boolean
    readOnly?: boolean
    onChanged?: (view: PluginSettingsView) => void
  }): unknown {
    const { control, t, disabled = false, readOnly = false } = props
    const [mode, setMode] = React.useState<DataSavingMode>('go')
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)

    React.useEffect(() => {
      let active = true
      void control<PluginSettingsView>('settings.get').then(view => {
        if (!active) return
        const current = view?.config?.dataSavingMode
        setMode(current === 'off' || current === 'pro' ? current : 'go')
      }).catch(() => undefined)
      return () => { active = false }
    }, [control])

    const select = async (next: DataSavingMode): Promise<void> => {
      if (busy || disabled || readOnly || next === mode) return
      setBusy(true)
      setError(undefined)
      try {
        const view = await control<PluginSettingsView>('settings.dataSaving.set', { mode: next })
        const saved = view?.config?.dataSavingMode
        setMode(saved === 'off' || saved === 'pro' ? saved : next)
        props.onChanged?.(view)
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const summary = MODE_SUMMARY[mode]
    const index = MODE_INDEX[mode]
    const statusClass = readOnly ? 'isReadonly' : busy ? 'isBusy' : error !== undefined ? 'isError' : 'isApplied'
    const statusContent = readOnly
      ? [React.createElement('span', { key: 'text' }, t('dataSavingReadOnly'))]
      : busy
        ? [
            React.createElement('span', { key: 'spinner', className: 'dshRemoteDsSpinner', 'aria-hidden': true }),
            React.createElement('span', { key: 'text' }, t('dataSavingSaving')),
          ]
        : [
            React.createElement('span', { key: 'dot', className: 'dshRemoteDsStatusDot', 'aria-hidden': true }),
            React.createElement('span', { key: 'text' }, t(error === undefined ? 'dataSavingApplied' : 'dataSavingFailed')),
          ]

    return React.createElement('div', { className: `dshRemoteDsSwitch${error === undefined ? '' : ' isError'}` },
      React.createElement('div', { className: 'dshRemoteDsHead' },
        React.createElement('div', { className: 'dshRemoteDsCopy' },
          React.createElement('div', { className: 'dshRemoteDsTitleLine' },
            React.createElement('h3', { className: 'dshRemoteDsTitle' }, t('dataSaving')),
            React.createElement('span', {
              className: `dshRemoteDsStatus ${statusClass}`,
              role: 'status',
              'aria-live': 'polite',
            }, ...statusContent)),
          React.createElement('p', { className: 'dshRemoteDsHint' }, t('dataSavingHint')))),
      React.createElement('div', {
        className: 'dshRemoteDsTrack',
        role: 'radiogroup',
        'aria-label': t('dataSavingGroup'),
        'aria-busy': busy ? 'true' : 'false',
        style: { '--ds-index': String(index) },
      },
        React.createElement('span', { className: 'dshRemoteDsThumb', 'aria-hidden': true }),
        ...MODES.map((value, valueIndex) => React.createElement('button', {
          key: value,
          type: 'button',
          role: 'radio',
          'aria-checked': mode === value,
          disabled: busy || disabled || readOnly,
          tabIndex: mode === value ? 0 : -1,
          className: 'dshRemoteDsOpt',
          onClick: () => { void select(value) },
          onKeyDown: (event: KeyboardEvent) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            if (busy || disabled || readOnly) return
            const offset = event.key === 'ArrowRight' ? 1 : -1
            const next = MODES[(valueIndex + offset + MODES.length) % MODES.length]
            if (next !== undefined) void select(next)
          },
        }, modeIcon(React, value), React.createElement('span', { className: 'dshRemoteDsOptLabel' }, modeLabel(value, t))))),
      React.createElement('div', { className: 'dshRemoteDsSummary', 'aria-live': 'polite' },
        React.createElement('div', { className: 'dshRemoteDsSummaryRow' },
          React.createElement('strong', { className: 'dshRemoteDsSummaryTitle' }, t(summary.title)),
          React.createElement('span', { className: 'dshRemoteDsSummaryDesc' }, t(summary.desc))),
        React.createElement('ul', { className: 'dshRemoteDsChips' },
          ...summary.chips.map(key => React.createElement('li', { key, className: 'dshRemoteDsChip' }, t(key))))),
      error === undefined ? null : React.createElement('p', { className: 'dshRemoteDsError', role: 'alert' }, error),
    )
  }
}

export function createForceRelaySwitch(React: ClientReact) {
  return function ForceRelaySwitch(props: {
    control: Control
    t: Translate
    disabled?: boolean
    readOnly?: boolean
    onChanged?: (view: PluginSettingsView) => void
  }): unknown {
    const { control, t, disabled = false, readOnly = false } = props
    const [enabled, setEnabled] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)

    React.useEffect(() => {
      let active = true
      void control<PluginSettingsView>('settings.get').then(view => {
        if (!active) return
        setEnabled(view?.config?.forceRelay === true)
      }).catch(() => undefined)
      return () => { active = false }
    }, [control])

    const toggle = async (next: boolean): Promise<void> => {
      if (busy || disabled || readOnly) return
      const previous = enabled
      setEnabled(next)
      setBusy(true)
      setError(undefined)
      try {
        const view = await control<PluginSettingsView>('settings.forceRelay.set', { enabled: next })
        const saved = view?.config?.forceRelay
        setEnabled(typeof saved === 'boolean' ? saved : next)
        props.onChanged?.(view)
      } catch (reason) {
        setEnabled(previous)
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    return React.createElement('div', {
      className: 'dshRemoteForceRelay',
      'aria-busy': busy ? 'true' : 'false',
    },
      React.createElement('div', { className: 'dshRemoteRow' },
        React.createElement('div', { className: 'dshRemoteRowText' },
          React.createElement('strong', null, t('forceRelay')),
          React.createElement('p', null, t('forceRelayHint'))),
        React.createElement('label', { className: 'dshRemoteToggle' },
          React.createElement('input', {
            type: 'checkbox',
            role: 'switch',
            checked: enabled,
            disabled: busy || disabled || readOnly,
            'aria-label': t('forceRelay'),
            onChange: (event: Event) => void toggle((event.target as HTMLInputElement).checked),
          }),
          React.createElement('span', { className: 'dshRemoteToggleTrack', 'aria-hidden': true }))),
      error === undefined ? null : React.createElement('p', {
        className: 'dshRemoteDsError dshRemoteForceRelayError',
        role: 'alert',
      }, error),
    )
  }
}
