import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { LoginDialog } from '../components/LoginDialog'
import { host } from '../host-api'
import { supportsRemoteLogin, type RemoteAuthCapabilities } from '../utils/remote-auth'
import { providers, startLogin, statusOf, type AccountStatus, type LoginResult, type Provider } from './agent-login'
import { BAC_NAMESPACE } from './i18n'
import './agent-accounts.css'

type Target = {
  connected: boolean
  remoteLabel?: string
  capabilities?: RemoteAuthCapabilities | null
}

const statusText: Record<AccountStatus | LoginResult['state'], string> = {
  checking: 'accounts.checking', signedIn: 'accounts.signedIn', signedOut: 'accounts.signedOut',
  missing: 'accounts.missing', unknown: 'accounts.unknown', unsupported: 'accounts.unsupported',
  busy: 'accounts.busy', offline: 'accounts.offline', failed: 'accounts.failed', expired: 'accounts.expired',
  cancelled: 'accounts.cancelled', pending: 'accounts.pending', authorization: 'accounts.authorization', device: 'accounts.device',
}
const list = Object.keys(providers) as Provider[]
const acp = (params: object) => invoke<unknown>('bac_agents', { op: 'login', params })

async function check(id: Provider): Promise<AccountStatus> {
  try {
    if (id === 'claude') return statusOf(id, await host.claude.authStatus())
    // accountInfo is desktop-local. accountList routes to the host of this profile.
    if (id === 'codex') return statusOf(id, await host.codex.accountList())
    return statusOf(id, await acp({ agentId: id, action: 'status' }))
  } catch {
    return 'unknown'
  }
}

function AccountsDialog({ connected, remoteLabel, capabilities, close }: Target & { close: () => void }) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const remote = remoteLabel !== undefined || connected
  const target = remote ? remoteLabel || t('accounts.remote') : t('accounts.local')
  const [states, setStates] = useState<Partial<Record<Provider, AccountStatus>>>({})
  const [refresh, setRefresh] = useState(0)
  const [provider, setProvider] = useState<Provider | null>(null)
  const [result, setResult] = useState<LoginResult>({ state: 'pending' })
  const flow = useRef<ReturnType<typeof startLogin> | null>(null)
  const [code, setCode] = useState('')
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    if (remote && !connected || provider) return
    let valid = true
    setStates({})
    for (const id of list) void check(id).then(status => {
      if (valid) setStates(current => ({ ...current, [id]: status }))
    })
    return () => { valid = false }
  }, [connected, remote, refresh, provider])
  useEffect(() => () => flow.current?.cancel(), [])

  function back() {
    flow.current?.cancel()
    flow.current = null
    setCode('')
    setOpenFailed(false)
    setProvider(null)
  }
  function login(id: Provider) {
    if (provider || flow.current || remote && !connected) return
    setProvider(id)
    if (id === 'agy' || id === 'grok') {
      setResult({ state: 'pending' })
      flow.current = startLogin(id, acp, reply => {
        setResult(reply)
        if (reply.state !== 'authorization') setCode('')
      })
    }
  }
  if (provider === 'claude' || provider === 'codex') {
    return <LoginDialog kind={provider} target={remote ? 'remote' : 'local'} hostLabel={target}
      onClose={back} onSuccess={() => {
        window.dispatchEvent(new CustomEvent(provider + '-account-switched', { detail: {} }))
        back()
      }} />
  }

  const dismiss = provider ? back : close
  const challenge = result.state === 'authorization' || result.state === 'device' ? result : null
  return (
    <div className="dialog-overlay" onClick={dismiss} onKeyDown={e => {
      if (e.key === 'Escape') { e.stopPropagation(); dismiss() }
    }}>
      <div className="dialog bac-accounts" role="dialog" aria-modal="true" aria-label={t('accounts.title')} onClick={e => e.stopPropagation()}>
        <div className="bac-accounts-heading">
          <h3>{provider ? providers[provider] : t('accounts.title')}</h3>
          <button className="dialog-btn cancel" type="button" onClick={dismiss} autoFocus>
            {t(!provider ? 'accounts.close' : challenge || result.state === 'pending' ? 'accounts.cancel' : 'accounts.back')}
          </button>
        </div>
        <p className="bac-accounts-target">{t('accounts.target', { target })}</p>
        {!provider ? <>
          {list.map(id => {
            const state = remote && !connected ? 'offline' : states[id] ?? 'checking'
            const unsupported = remote && (id === 'claude' || id === 'codex') && !supportsRemoteLogin(capabilities, id)
            const canLogin = !unsupported && (state === 'signedOut' || state === 'unknown')
            return <div className="bac-accounts-row" key={id} data-provider={id}>
              <div>
                <strong>{providers[id]}</strong>
                <div className={'bac-accounts-state ' + state} role="status">{t(statusText[state])}</div>
                {unsupported && connected && state !== 'signedIn' && <small>{t('accounts.unsupported')}</small>}
              </div>
              {canLogin && <button className="dialog-btn confirm" type="button" onClick={() => login(id)}>{t('accounts.signIn')}</button>}
            </div>
          })}
          <div className="dialog-actions">
            <button className="dialog-btn secondary" type="button" onClick={() => setRefresh(n => n + 1)}
              disabled={remote && !connected || list.some(id => !states[id])}>{t('accounts.refresh')}</button>
          </div>
        </> : challenge ? <>
          <p>{t(statusText[challenge.state])}</p>
          <a href={challenge.url} rel="noreferrer" className="bac-accounts-url" onClick={event => {
            event.preventDefault()
            void host.shell.openExternal(challenge.url).catch(() => setOpenFailed(true))
          }}>{challenge.url}</a>
          {openFailed && <p role="alert">{t('accounts.openFailed')}</p>}
          {challenge.state === 'device'
            ? <strong className="bac-accounts-code">{challenge.code}</strong>
            : <form onSubmit={event => { event.preventDefault(); flow.current?.submit(code.trim()) }}>
              <input className="dialog-input" type="password" autoComplete="off" spellCheck={false}
                placeholder={t('accounts.code')} aria-label={t('accounts.code')} maxLength={4096}
                value={code} onChange={event => setCode(event.target.value)} />
              <div className="dialog-actions">
                <button className="dialog-btn confirm" type="submit" disabled={!/^[!-~]{1,4096}$/.test(code.trim())}>{t('accounts.submit')}</button>
              </div>
            </form>}
        </> : <p role="status">{t(statusText[result.state])}</p>}
      </div>
    </div>
  )
}

export function AgentAccounts(props: Target) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const [open, setOpen] = useState(false)
  return (
    <div className="workspace-account-chip-wrap">
      <button className="workspace-account-chip bac-accounts-button" type="button"
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{t('accounts.title')}</button>
      {open && createPortal(<AccountsDialog {...props} close={() => setOpen(false)} />, document.body)}
    </div>
  )
}
