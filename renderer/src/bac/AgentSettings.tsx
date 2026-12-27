// The settings of the agents that run in their own programs: where each program is found, how
// it is started, and how the user signs in to it. For the agents of a remote host the app shows
// what that host says of them; how they are started is set on the host itself.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { AgentPermissionDefault } from './AgentPermissions'
import { messageOf } from './agent-session'
import { formOf, joinArgs, launchSettings, type AgentForm } from './agent-settings'
import {
  configureAgent, offeredAgents, refreshOfferedAgents, subscribeOfferedAgents,
  type AgentLaunchSettings, type OfferedAgent,
} from './agents'
import { BAC_NAMESPACE } from './i18n'
import './agents.css'

type Outcome = { kind: 'idle' | 'saving' | 'saved' } | { kind: 'refused'; text: string }

function AgentLaunchForm({ agent }: { agent: OfferedAgent }) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const stored = formOf(agent)
  const [form, setForm] = useState<AgentForm>(stored)
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' })

  // The form follows what the host stores: after a save, and after the defaults are put back.
  // Asking the host again without a change leaves what is being typed alone.
  useEffect(() => {
    setForm({ command: stored.command, args: stored.args, env: stored.env })
  }, [stored.args, stored.command, stored.env])

  const edit = (field: keyof AgentForm, value: string) => {
    setForm(before => ({ ...before, [field]: value }))
    setOutcome({ kind: 'idle' })
  }

  const store = (settings: AgentLaunchSettings) => {
    setOutcome({ kind: 'saving' })
    configureAgent(agent.id, settings).then(
      () => setOutcome({ kind: 'saved' }),
      error => setOutcome({ kind: 'refused', text: t('settings.saveFailed', { error: messageOf(error) }) }),
    )
  }

  const save = () => {
    const asked = launchSettings(agent, form)
    if ('settings' in asked) store(asked.settings)
    else setOutcome({ kind: 'refused', text: asked.error === 'args' ? t('settings.argsError') : t('settings.envError', { line: asked.line }) })
  }

  const saving = outcome.kind === 'saving'
  return (
    <div className="bac-agent-settings">
      <div className="bac-agent-settings-name">
        {agent.name}
        {agent.custom && <span className="bac-agent-note">{t('settings.changed')}</span>}
      </div>
      <p className="settings-hint">
        {agent.path ? t('settings.found', { path: agent.path }) : t('settings.missing', { command: agent.command })}
      </p>
      <AgentPermissionDefault agent={agent.id} name={agent.name} />
      <div className="settings-group">
        <label>{t('settings.command')}</label>
        <input type="text" spellCheck={false} value={form.command} onChange={event => edit('command', event.target.value)} />
        <p className="settings-hint">{t('settings.commandHint', { default: agent.defaultCommand })}</p>
      </div>
      <div className="settings-group">
        <label>{t('settings.args')}</label>
        <input type="text" spellCheck={false} value={form.args} onChange={event => edit('args', event.target.value)} />
        <p className="settings-hint">{t('settings.argsHint', { default: joinArgs(agent.defaultArgs) })}</p>
      </div>
      <div className="settings-group">
        <label>{t('settings.env')}</label>
        <textarea rows={3} spellCheck={false} value={form.env} onChange={event => edit('env', event.target.value)} />
        <p className="settings-hint">{t('settings.envHint')}</p>
      </div>
      {agent.signIn && <p className="settings-hint">{t('settings.signIn', { command: agent.signIn })}</p>}
      <div className="bac-agent-settings-actions">
        <button className="settings-btn" onClick={save} disabled={saving}>{t('settings.save')}</button>
        <button className="settings-btn" onClick={() => store({})} disabled={saving || !agent.custom}>{t('settings.useDefaults')}</button>
        {outcome.kind === 'saved' && <span className="bac-agent-note">{t('settings.saved')}</span>}
        {outcome.kind === 'refused' && <span className="bac-agent-notice">{outcome.text}</span>}
      </div>
    </div>
  )
}

function RemoteAgent({ agent }: { agent: OfferedAgent }) {
  const { t } = useTranslation(BAC_NAMESPACE)
  return (
    <div className="bac-agent-settings">
      <div className="bac-agent-settings-name">{agent.name}</div>
      <AgentPermissionDefault agent={agent.id} name={agent.name} />
      <p className="settings-hint">{agent.available ? t('settings.remoteInstalled') : t('settings.remoteMissing')}</p>
      <p className="settings-hint">{t('settings.remoteSetup', { name: agent.name })}</p>
      {agent.signIn && <p className="settings-hint">{t('settings.remoteSignIn', { command: agent.signIn })}</p>}
    </div>
  )
}

export function AgentSettings() {
  const { t } = useTranslation(BAC_NAMESPACE)
  const offered = useSyncExternalStore(subscribeOfferedAgents, offeredAgents)
  const remote = offered.agents.some(agent => agent.remote)

  useEffect(() => {
    void refreshOfferedAgents()
  }, [])

  return (
    <div className="settings-section">
      <h3>{t('settings.title')}</h3>
      <p className="settings-hint">{remote ? t('settings.introRemote') : t('settings.intro')}</p>
      {offered.known && offered.agents.length === 0 && <p className="settings-hint">{t('settings.notOffered')}</p>}
      {offered.agents.map(agent => agent.remote
        ? <RemoteAgent key={agent.id} agent={agent} />
        : <AgentLaunchForm key={agent.id} agent={agent} />)}
      <button className="settings-btn" onClick={() => void refreshOfferedAgents()}>{t('settings.check')}</button>
    </div>
  )
}
