import { useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import {
  PERMISSION_MODES, modeOf, permissionScope, readDefaultMode, saveDefaultMode,
  subscribePermissionScope, type AcpPermissionMode,
} from './agent-permissions'
import { BAC_NAMESPACE } from './i18n'

const hints = {
  default: 'mode.askHint',
  acceptEdits: 'mode.editsHint',
  dontAsk: 'mode.denyHint',
  bypassPermissions: 'mode.allHint',
} as const

/** Choice and confirmation are separate. Keyboard navigation across the list
 * cannot accidentally approve a pending command or enable a future bypass. */
export function AgentPermissions({ name, value, defaults, disabled, waiting, onApply }: {
  name: string
  value: AcpPermissionMode
  defaults?: boolean
  disabled: boolean
  waiting?: boolean
  onApply: (mode: AcpPermissionMode) => void
}) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const [selected, setSelected] = useState(value)
  const changed = selected !== value
  const title = t('mode.title', { name, mode: t(`mode.${value}`) })
  return (
    <div className="bac-agent-mode">
      <label>
        <span>{defaults ? t('mode.defaultForProfile') : t('mode.label')}</span>
        <select
          className={`claude-effort-select claude-mode-${selected}`}
          disabled={disabled}
          value={selected}
          title={`${title} · ${t(hints[value])}`}
          onChange={event => setSelected(modeOf(event.target.value))}
        >
          {PERMISSION_MODES.map(mode => (
            <option key={mode} value={mode} title={t(hints[mode])}>{t(`mode.${mode}`)}</option>
          ))}
        </select>
      </label>
      {changed && <>
        <button type="button" disabled={disabled} onClick={() => onApply(selected)}>
          {defaults ? t('mode.save') : waiting ? t('mode.applyWaiting') : t('mode.apply')}
        </button>
        <button type="button" disabled={disabled} onClick={() => setSelected(value)}>{t('mode.cancel')}</button>
      </>}
      {(changed || defaults || waiting) && (
        <div className="bac-agent-mode-hint" aria-live="polite">
          {changed && <span>{title} </span>}
          <span className={selected === 'bypassPermissions' ? 'claude-mode-bypassPermissions' : ''}>{t(hints[selected])}</span>
        </div>
      )}
    </div>
  )
}

function ProfileDefault({ binding, agent, name }: { binding: string | null; agent: string; name: string }) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const [mode, setMode] = useState(() => readDefaultMode(binding, agent))
  const [failed, setFailed] = useState(false)
  const save = (next: AcpPermissionMode) => {
    const saved = saveDefaultMode(binding, agent, next)
    setFailed(!saved)
    if (saved) setMode(next)
  }
  return (
    <div className="settings-group">
      <AgentPermissions key={mode} name={name} defaults value={mode} disabled={!binding} onApply={save} />
      <p className="settings-hint">{t('mode.scopeHint')}</p>
      {(failed || !binding) && <div role="alert" className="bac-agent-notice">{t('mode.saveFailed')}</div>}
    </div>
  )
}

export function AgentPermissionDefault({ agent, name }: { agent: string; name: string }) {
  const binding = useSyncExternalStore(subscribePermissionScope, permissionScope)
  return <ProfileDefault key={binding} binding={binding} agent={agent} name={name} />
}
