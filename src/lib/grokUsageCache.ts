import { useUiStore } from '../stores/uiStore'
import { getGrokUsage, type GrokUsage } from './tauri'
import { createUsageLoader, registerUsageLoad } from './usageLoader'
import { USAGE_HELD_BACK } from './usageThrottle'

const API_READING_TTL_MS = 60_000

const loader = createUsageLoader<GrokUsage>({
  provider: 'grok',
  storageKey: 'onetho.grokUsageThrottle.v1',
  ttlMs: API_READING_TTL_MS,
  read: () => getGrokUsage(),
  rateLimit: { fromResult: (usage) => (usage.status === 'rate_limited' ? 0 : null) },
  isRateLimited: (usage) => usage.status === 'rate_limited',
  onSuccess: (usage) => useUiStore.getState().setGrokUsage(usage),
  onAccessOff: () => useUiStore.getState().setGrokUsage(null),
  onFailure: (error) => {
    if (error === USAGE_HELD_BACK) {
      return useUiStore.getState().grokUsage
    }
    useUiStore.getState().setGrokUsage(null)
    return null
  },
})

registerUsageLoad('grok', (force) => loadGrokUsage(force))

export function grokUsageRetryAt(): number | null {
  return loader.retryAt()
}

export function grokUsageNextRequestAt(): number {
  return loader.nextRequestAt()
}

export function resetGrokUsageThrottle(): void {
  loader.reset()
}

export async function getCachedGrokUsage(force = false): Promise<GrokUsage> {
  return loader.get(force)
}

export { USAGE_HELD_BACK as GROK_USAGE_HELD_BACK }

export async function loadGrokUsage(force = false): Promise<GrokUsage | null> {
  const usage = await loader.load(force)
  return usage?.status === 'ready' && usage.windows.length > 0 ? usage : null
}
