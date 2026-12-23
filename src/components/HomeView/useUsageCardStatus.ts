import { useEffect, useState } from 'react'

import { getLocale, useT } from '../../lib/i18n'
import type { UsageProviderId } from '../../lib/types'
import { useUiStore } from '../../stores/uiStore'

function formatClock(atMs: number): string {
  return new Date(atMs).toLocaleTimeString(getLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * What every usage card reads from the shared status: whether a read is on its way, how the last
 * one failed, and for how long a refresh would not reach the provider.
 */
export function useUsageCardStatus(provider: UsageProviderId, nextRequestAt: number) {
  const t = useT()
  const loading = useUiStore((s) => s.usageStatus[provider].loading)
  const error = useUiStore((s) => s.usageStatus[provider].error)
  const retryAt = useUiStore((s) => s.usageStatus[provider].retryAt)
  // Re-render when the next request becomes possible, so the button comes back on its own.
  const [, setTick] = useState(0)
  useEffect(() => {
    const wait = nextRequestAt - Date.now()
    if (wait <= 0) return
    const timer = window.setTimeout(() => setTick((n) => n + 1), wait + 50)
    return () => window.clearTimeout(timer)
  }, [nextRequestAt])
  const now = Date.now()
  return {
    loading,
    error,
    /** Says when the cooldown the provider asked for ends, while it is still running. */
    retryHint:
      retryAt !== null && retryAt > now
        ? t('widget.usageRetryAt', { time: formatClock(retryAt) })
        : null,
    /** Set while a refresh would not reach the provider; says when it would. */
    refreshBlockedTitle:
      nextRequestAt > now ? t('widget.usageRetryAt', { time: formatClock(nextRequestAt) }) : null,
  }
}
