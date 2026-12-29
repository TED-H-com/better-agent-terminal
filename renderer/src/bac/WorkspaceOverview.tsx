import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { host, isTauri } from '../host-api'
import { workspaceStore } from '../stores/workspace-store'
import { openWorkspaceMap } from './dashboard'
import type { TerminalInstance, Workspace } from '../types'
import { getAgentPreset } from '../types/agent-presets'
import { BAC_NAMESPACE } from './i18n'
import { projectOverview, sessionState } from './workspace-overview'
import './workspace-overview.css'

const stateLabels = {
  running: 'overview.running', waiting: 'overview.waiting', error: 'overview.error', idle: 'overview.idle',
}

interface Summary {
  branch: string
  changes: number
  commits: { hash: string; message: string }[]
}

export function WorkspaceOverview({ workspace, terminals, active, remote, connected, onFocus, onGit }: {
  workspace: Workspace
  terminals: TerminalInstance[]
  active: boolean
  remote?: string
  connected: boolean
  onFocus(id: string): void
  onGit(): void
}) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const { rows, running, attention, worktrees } = projectOverview(workspace.id, terminals)
  const [filter, setFilter] = useState<'all' | 'running' | 'attention' | 'worktrees'>('all')
  const [git, setGit] = useState<Summary | null>()
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(false)
  const [map, setMap] = useState<'idle' | 'opening' | 'failed'>('idle')
  const path = workspace.folderPath
  // A disconnected remote window must never query the desktop's matching path.
  const offline = remote !== undefined && !connected
  const openMap = async () => {
    if (offline || !active || map === 'opening') return
    const profile = workspaceStore.getViewedRemoteProfileId()
    if ((remote !== undefined) !== (profile !== null)) {
      setMap('failed')
      return
    }
    setMap('opening')
    setMap(await openWorkspaceMap(workspace.id, profile) ? 'idle' : 'failed')
  }
  useEffect(() => {
    if (offline) {
      setGit(null)
      setLoading(false)
      return
    }
    if (!active) return
    let cancelled = false
    setLoading(true)
    // These calls use the window's normal BAT transport. No Fleet scan, credential
    // lookup or extra Central is needed for the current workspace.
    void Promise.all([host.git.getBranch(path), host.git.getStatus(path), host.git.getLog(path, 4)])
      .then(([branch, changes, commits]) => {
        if (!cancelled) setGit(branch ? { branch, changes: changes.length, commits } : null)
      }).catch(() => { if (!cancelled) setGit(null) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [active, revision, path, offline])
  const visible = rows.filter(row => filter === 'all' || (filter === 'attention'
    ? row.hasPendingAction || row.runtimeError
    : filter === 'running' ? sessionState(row) === 'running' : row.worktreePath))
  return <section className="workspace-tab-content bac-overview" aria-label={t('overview.title')}>
    <header>
      <div><small>{t('overview.title')} · {remote || t('overview.local')}</small>
        <h2>{workspace.alias || workspace.name}</h2>
        <code>{path}</code>
      </div>
      <div className="bac-workspace-actions">
        {isTauri() && <button type="button" className="bac-workspace-map" disabled={offline || !active || map === 'opening'}
          aria-busy={map === 'opening'} onClick={openMap}>{t(map === 'opening' ? 'overview.openingMap' : 'overview.map')}</button>}
        <button type="button" disabled={offline || loading} onClick={() => setRevision(n => n + 1)}>{t('overview.refresh')}</button>
      </div>
    </header>
    {map === 'failed' && <p role="status">{t('overview.mapUnavailable')}</p>}
    <div className="bac-project-counts">
      {([
        ['all', t('overview.sessions'), rows.length],
        ['running', t('overview.running'), running],
        ['attention', t('overview.attention'), attention],
        ['worktrees', t('overview.worktrees'), worktrees],
      ] as const).map(([key, label, total]) => <button type="button" key={key}
        aria-pressed={filter === key} onClick={() => setFilter(filter === key ? 'all' : key)}>
        <span>{label}</span><strong>{total}</strong>
      </button>)}
    </div>
    <div className="bac-project-details">
      <section><h3>{t('overview.sessions')}</h3>
        {!visible.length && <p>{t('overview.empty')}</p>}
        {visible.map(row => {
          const state = sessionState(row)
          const preset = row.agentPreset && getAgentPreset(row.agentPreset)
          const agent = preset ? preset.name : t('overview.terminal')
          return <button className="bac-session-row" type="button" key={row.id} onClick={() => onFocus(row.id)}>
            <div><strong>{row.alias || row.title || agent}</strong>
              <small>{[agent, row.model, row.worktreeBranch].filter(Boolean).join(' · ')}</small>
              {row.hasPendingAction && row.pendingActionLabel && <small>{row.pendingActionLabel}</small>}
            </div>
            <span data-state={state}>{t(stateLabels[state])}</span>
          </button>
        })}
      </section>
      <section aria-busy={loading}>
        <h3>Git</h3>
        {offline ? <p>{t('accounts.offline')}</p> : git ? <>
          <button type="button" className="bac-git-link" onClick={onGit}>
            <strong>{git.branch}</strong><small>{t('overview.changes', { total: git.changes })} ↗</small>
          </button>
          {git.commits.map(commit => <p key={commit.hash}><code>{commit.hash.slice(0, 7)}</code> {commit.message.split('\n')[0]}</p>)}
        </> : <p>{loading ? '…' : t('overview.noGit')}</p>}
      </section>
    </div>
  </section>
}
