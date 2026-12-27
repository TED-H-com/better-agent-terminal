import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { host, isTauri } from '../host-api'
import { BAC_NAMESPACE } from './i18n'
import { needsPairing, pairingInput, sameTarget, type PairingTarget } from './pairing'
import './pairing.css'

const dismissed = 'suite-pairing-offer-v1'
export function ImportPairings({ startup = false, onImported }: {
  startup?: boolean
  onImported?: () => Promise<void>
}) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const [visible, setVisible] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [result, setResult] = useState<number | null>(null)
  useEffect(() => {
    if (!isTauri()) return
    try { if (startup && localStorage.getItem(dismissed)) return } catch { /* optional */ }
    let alive = true
    void invoke<number>('bac_import_pairings', { apply: false }).then(n => {
      if (alive && n > 0) setVisible(true)
    }).catch(() => {})
    return () => { alive = false }
  }, [startup])
  if (!visible) return null
  const hide = () => {
    setVisible(false)
    try { localStorage.setItem(dismissed, '1') } catch { /* optional */ }
  }
  async function submit() {
    setWaiting(true)
    try {
      const count = await invoke<number>('bac_import_pairings', { apply: true })
      setResult(count)
      if (count) await onImported?.()
    } catch {
      setResult(-1)
    } finally { setWaiting(false) }
  }
  return <section className={'bac-import' + (startup ? ' bac-import-offer' : '')}>
    <span role="status">{result === null ? t('pairing.offer') : result > 0
      ? t('pairing.done', { total: result }) : t(result < 0 ? 'pairing.unavailable' : 'pairing.none')}</span>
    {result === null && <button type="button" className="dialog-btn confirm" disabled={waiting}
      onClick={() => void submit()}>{t('pairing.import')}</button>}
    <button type="button" className="dialog-btn secondary" disabled={waiting} onClick={hide}>
      {t('dashboard.close')}
    </button>
  </section>
}

export function Pairing({ target, cancel, connected }: {
  target: PairingTarget
  cancel: () => void
  connected: () => void
}) {
  const { t } = useTranslation(BAC_NAMESPACE)
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    input.current?.focus()
    return () => el.close()
  }, [])
  async function current() {
    const list = await host.profile.listLocal()
    return list.profiles.find(p => sameTarget(target, p))
  }
  async function recheck() {
    if (busy) return
    setBusy(true)
    try {
      const profile = await current()
      if (profile && !needsPairing(profile)) connected()
      else setFailed(true)
    } catch { setFailed(true) } finally { setBusy(false) }
  }
  async function pair() {
    if (busy || !input.current) return
    const pin = target.remoteFingerprint!
    const token = pairingInput(input.current.value, pin)
    input.current.value = ''
    if (!token) { setFailed(true); return }
    setFailed(false)
    setBusy(true)
    try {
      const profile = await current()
      if (!profile) throw new Error()
      if (!needsPairing(profile)) return connected()
      const route = target.sshTarget
        ? await host.remoteTunnel.ensure({ profileId: target.id })
        : { ready: true, host: target.remoteHost!, port: target.remotePort || 9876 }
      if (!route.ready) throw new Error()
      const reply = await host.remote.listProfiles(route.host, route.port, token, pin)
      if ('error' in reply || !reply.profiles.some(p => p.id === (target.remoteProfileId || 'default'))) throw new Error()
      await invoke('bac_pair_profile', { expected: profile, token })
      const saved = await current()
      if (!saved || needsPairing(saved)) throw new Error()
      connected()
    } catch {
      setFailed(true)
    } finally { setBusy(false) }
  }
  return <dialog ref={dialog} className="dialog bac-pairing" aria-label={t('pairing.title')}
    onCancel={e => { e.preventDefault(); if (!busy) cancel() }}>
    <h3>{t('pairing.title')} · {target.name}</h3>
    <p>{target.sshTarget || target.remoteHost} · {target.remoteProfileId || 'default'}</p>
    <code dir="ltr">{target.remoteFingerprint}</code>
    <form onSubmit={event => { event.preventDefault(); void pair() }}>
      <label>{t('pairing.label')}
        <input type="password" ref={input} autoComplete="off" spellCheck={false} disabled={busy} required />
      </label>
      {failed && <p role="alert">{t('pairing.failed')}</p>}
      <div className="dialog-actions">
        <button type="button" className="dialog-btn cancel" disabled={busy} onClick={cancel}>{t('dashboard.cancel')}</button>
        <button type="button" className="dialog-btn secondary" disabled={busy} onClick={() => void recheck()}>{t('pairing.recheck')}</button>
        <button type="submit" className="dialog-btn confirm" disabled={busy}>{t('pairing.connect')}</button>
      </div>
    </form>
    {!busy && <ImportPairings onImported={async () => {
      if ((await current())?.remoteToken) connected()
    }} />}
  </dialog>
}
