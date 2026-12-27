import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isTauri } from '../host-api'
import { allowSharing, dashboard, presentation, stopSharing, type DashboardOp, type DashboardReply } from './dashboard'
import { DashboardSharing } from './DashboardSharing'
import { BAC_NAMESPACE } from './i18n'
import './dashboard.css'

export function DashboardControl() {
  const { t } = useTranslation(BAC_NAMESPACE)
  const dialog = useRef<HTMLDialogElement>(null)
  const [reply, setReply] = useState<DashboardReply | null>(null)
  const [waiting, setWaiting] = useState(false)
  // The stop of the central and the sharing each ask once before anything happens.
  const [confirming, setConfirming] = useState<'stop' | 'share' | null>(null)
  const flight = useRef(false)
  if (!isTauri()) return null

  async function run(op: DashboardOp | (() => Promise<DashboardReply>)) {
    if (flight.current) return
    flight.current = true
    setConfirming(null)
    setWaiting(true)
    const next = await (typeof op === 'function' ? op() : dashboard(op))
    setReply(next)
    flight.current = false
    setWaiting(false)
    if (op === 'open' && (!next.window || next.notice)) dialog.current?.showModal()
  }

  const view = reply && presentation(reply)
  return (
    <>
      <button className="settings-btn bac-dashboard-button" disabled={waiting} aria-busy={waiting}
        onClick={() => void run('open')} title={t('dashboard.open')}>
        {waiting ? t('dashboard.opening') : t('dashboard.title')}
      </button>
      <button className="settings-btn bac-dashboard-settings" disabled={waiting}
        aria-label={t('dashboard.controls')} title={t('dashboard.controls')} onClick={() => {
        setConfirming(null)
        dialog.current?.showModal()
        void run('status')
      }}>⚙</button>
      <dialog className="dialog bac-dashboard" aria-label={t('dashboard.title')} ref={dialog}
        onCancel={event => {
          if (confirming) {
            event.preventDefault()
            setConfirming(null)
          }
        }}>
        <h3>{t('dashboard.title')}</h3>
        <p>{t('dashboard.local')}</p>
        {confirming === 'stop' ? (
          <>
            <p role="alert">{t('dashboard.warning')}</p>
            <div className="dialog-actions">
              <button className="dialog-btn cancel" onClick={() => setConfirming(null)}>{t('dashboard.cancel')}</button>
              <button className="dialog-btn confirm" onClick={() => void run('stop')}>{t('dashboard.confirm')}</button>
            </div>
          </>
        ) : confirming === 'share' ? (
          <>
            <p role="alert" className="bac-dashboard-share-confirm">{t('dashboard.shareConfirm')}</p>
            <div className="dialog-actions">
              <button className="dialog-btn cancel" onClick={() => setConfirming(null)}>{t('dashboard.cancel')}</button>
              <button className="dialog-btn confirm" onClick={() => void run(allowSharing)}>{t('dashboard.shareAllow')}</button>
            </div>
          </>
        ) : (
          <>
            {reply && view && (
              <div aria-live="polite">
                <div className="bac-dashboard-runtime">
                  <strong>{t('dashboard.runtime')} {reply.version}</strong>
                  <button className="dialog-btn secondary" disabled={waiting}
                    onClick={() => void run('choose')}>{t('dashboard.choose')}</button>
                </div>
                <p>{t(view.runtime)}</p>
                {reply.program && <p>{t('dashboard.program')}<code>{reply.program}</code></p>}
                <strong>{t(view.central)}</strong>
                {view.notice && !waiting && <p role="alert">{t(view.notice)}</p>}
                <DashboardSharing view={view} waiting={waiting}
                  onShare={() => setConfirming('share')} onUnshare={() => void run(stopSharing)} />
              </div>
            )}
            {waiting && <p role="status">{t('dashboard.waiting')}</p>}
            <div className="dialog-actions">
              <button className="dialog-btn secondary" disabled={waiting} onClick={() => void run('status')}>
                {t('dashboard.check')}
              </button>
              <button className="dialog-btn secondary" disabled={waiting || !view?.canStart}
                onClick={() => void run('start')}>{t('dashboard.start')}</button>
              <button className="dialog-btn secondary" disabled={waiting || !view?.canStop}
                onClick={() => setConfirming('stop')}>{t('dashboard.stop')}</button>
              <button className="dialog-btn secondary bac-dashboard-open" disabled={waiting || !view?.canOpen}
                onClick={() => void run('open')}>{t(view?.open ?? 'dashboard.open')}</button>
              <button className="dialog-btn cancel" onClick={() => dialog.current?.close()}>{t('dashboard.close')}</button>
            </div>
          </>
        )}
      </dialog>
    </>
  )
}
