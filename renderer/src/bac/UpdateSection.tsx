import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { updatesWithheld } from './agents'
import { BAC_NAMESPACE } from './i18n'

export function UpdateContent({ withheld, children }: { withheld: boolean | null, children?: ReactNode }) {
  const { t } = useTranslation(BAC_NAMESPACE)
  if (withheld === null) return null
  if (!withheld) return <>{children}</>
  return <p className="about-description">{t('updates.withheld')}</p>
}

export function UpdateSection({ children }: { children?: ReactNode }) {
  const [withheld, setWithheld] = useState<boolean | null>(null)
  useEffect(() => {
    void updatesWithheld().then(setWithheld, () => setWithheld(true))
  }, [])
  return <UpdateContent withheld={withheld}>{children}</UpdateContent>
}
