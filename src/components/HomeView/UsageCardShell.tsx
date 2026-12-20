import { Loader2, RefreshCw } from 'lucide-react'
import { type ReactNode, useState } from 'react'

import { useT } from '../../lib/i18n'
import styles from './HomeView.module.css'

export function CardHead({
  badgeClass,
  icon,
  name,
  plan,
  accent,
  hasData,
  onRefresh,
  refreshBlockedTitle,
  loading = false,
}: {
  badgeClass: string
  icon: ReactNode
  name: string
  plan?: string
  accent: string
  hasData: boolean
  onRefresh: () => Promise<void>
  /** Set while a refresh would not reach the provider; disables the button and says why. */
  refreshBlockedTitle?: string | null
  /** A read started elsewhere (a poll, the modal opening) is on its way. */
  loading?: boolean
}) {
  const t = useT()
  const [clicked, setRefreshing] = useState(false)
  const refreshing = clicked || loading
  const handle = async () => {
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }
  return (
    <div className={styles.cardHead}>
      <div className={`${styles.badge} ${badgeClass}`}>{icon}</div>
      <span className={styles.name}>{name}</span>
      {plan && <span className={styles.plan}>{plan}</span>}
      <div className={styles.headRight}>
        {hasData && (
          <span className={styles.live}>
            <span className={styles.liveDot} style={{ background: accent }} />
            {t('widget.live')}
          </span>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          onClick={handle}
          disabled={refreshing || !!refreshBlockedTitle}
          title={refreshBlockedTitle ?? (hasData ? t('widget.refreshUsage') : t('widget.tryAgain'))}
        >
          <RefreshCw size={12} className={refreshing ? styles.iconBtnSpin : undefined} />
        </button>
      </div>
    </div>
  )
}

/**
 * What a card shows in place of its meters. A read on its way and a provider that asked to wait
 * read the same on every card; anything else is the card's own title and hint.
 */
export function UsageCardEmpty({
  loading = false,
  retryHint = null,
  title,
  hint,
}: {
  /** A read is on its way and the card has no reading to show meanwhile. */
  loading?: boolean
  /** Set while the provider's cooldown runs; says when it ends. */
  retryHint?: string | null
  title?: string
  hint?: string
}) {
  const t = useT()
  if (loading) {
    return (
      <div className={styles.usageEmpty} role="status">
        <Loader2 size={16} className={styles.usageLoader} />
        <span className={styles.usageEmptyHint}>{t('widget.usageLoading')}</span>
      </div>
    )
  }
  return (
    <div className={styles.usageEmpty}>
      <span className={styles.usageEmptyTitle}>
        {retryHint ? t('widget.usageRateLimited') : title}
      </span>
      <span className={styles.usageEmptyHint}>{retryHint ?? hint}</span>
    </div>
  )
}
