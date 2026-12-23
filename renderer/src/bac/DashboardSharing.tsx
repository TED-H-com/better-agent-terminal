import { useTranslation } from 'react-i18next'
import type { presentation } from './dashboard'
import { BAC_NAMESPACE } from './i18n'

// What the Dashboard dialog says about the sharing with the Connector on this
// computer, and the buttons that change it. Where sharing is not available on
// this system, there is nothing to change and no button is offered.
export function DashboardSharing({ view, waiting, onShare, onUnshare }: {
  view: ReturnType<typeof presentation>
  waiting: boolean
  onShare: () => void
  onUnshare: () => void
}) {
  const { t } = useTranslation(BAC_NAMESPACE)
  return (
    <div className="bac-dashboard-share">
      <p>{t(view.sharing)}</p>
      {view.canUnshare && <p>{t('dashboard.unshareNote')}</p>}
      {(view.canShare || view.canUnshare) && (
        <div className="dialog-actions">
          <button className="dialog-btn secondary" disabled={waiting || !view.canShare}
            onClick={onShare}>{t('dashboard.share')}</button>
          <button className="dialog-btn secondary" disabled={waiting || !view.canUnshare}
            onClick={onUnshare}>{t('dashboard.unshare')}</button>
        </div>
      )}
    </div>
  )
}
