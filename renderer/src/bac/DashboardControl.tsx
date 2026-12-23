import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isTauri } from '../host-api'
import { dashboard, presentation, type DashboardOp, type DashboardReply } from './dashboard'
import { BAC_NAMESPACE } from './i18n'
import './dashboard.css'

export function DashboardControl() {
  const { t } = useTranslation(BAC_NAMESPACE)
  const dialog = useRef<HTMLDialogElement>(null)
  const [reply, setReply] = useState<DashboardReply | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  if (!isTauri()) return null

  async function run(op: DashboardOp) {
    if (waiting) return
    setConfirming(false)
    setWaiting(true)
    const next = await dashboard(op)
    setReply(next)
    setWaiting(false)
  }

  const view = reply && presentation(reply)
  return (
    <>
      <button className="settings-btn bac-dashboard-button" onClick={() => {
        setConfirming(false)
        dialog.current?.showModal()
        void run('status')
      }}>{t('dashboard.title')}</button>
      <dialog className="dialog bac-dashboard" aria-label={t('dashboard.title')} ref={dialog}
        onCancel={event => {
          if (confirming) {
            event.preventDefault()
            setConfirming(false)
          }
        }}>
        <h3>{t('dashboard.title')}</h3>
        <p>{t('dashboard.local')}</p>
        {confirming ? (
          <>
            <p role="alert">{t('dashboard.warning')}</p>
            <div className="dialog-actions">
              <button className="dialog-btn cancel" onClick={() => setConfirming(false)}>{t('dashboard.cancel')}</button>
              <button className="dialog-btn confirm" onClick={() => void run('stop')}>{t('dashboard.confirm')}</button>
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
                onClick={() => setConfirming(true)}>{t('dashboard.stop')}</button>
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
